/**
 * 包加载：只读内置包目录与数据目录里的 Playbook 包，绝不出网、绝不执行包内代码。
 * 路径安全用 realpath 前缀守卫：包目录必须落在包根内，包内每个条目（含符号链接、
 * junction 解析后的真实路径）必须落在「包目录自身」的真实路径之内。
 *
 * 两类包分开：
 * - 内置包随壳分发，在 <packageDir>/packs（只读，程序目录）；
 * - 用户包在 <dataDir>/humanlike-remake/packs（或配置的 packsRoot）。
 * 同 id 时内置包优先；只有替换台账里记录了「显式批准 + 内容指纹一致 + 内置包未变」
 * 的用户包才盖过内置包。
 */
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { classifyFile, isPackFileKind, validatePack } from 'humanlike-playbook-schema';
import type {
  ImplementationInfo,
  ModuleManifest,
  PackFile,
  Playbook,
  ValidationIssue,
} from 'humanlike-playbook-schema';
import { DATA_NAMESPACE, toolIdProblem } from './identity.ts';
import { fingerprintFiles } from './packs/fingerprint.ts';
import { readOverrides } from './packs/overrides.ts';
import { IMPLEMENTATION_INFOS } from './registry.ts';
import { byCodePoints, messageOf } from './util.ts';

/** 包 id 与共享校验器的 PACK_ID_PATTERN 同形（共享包未导出该常量，这里只为提前给出人话原因）。 */
const ACTIVE_PACK_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** 读取上限，防止恶意/损坏的包把进程拖垮；与共享校验器的文件上限同量级。 */
const MAX_READ_BYTES = 512 * 1024;
const MAX_WALK_ENTRIES = 1000;

/** 内置包目录名（相对壳的安装目录）。world 与 PackManager 都从这里取，不各写一份。 */
export const BUILTIN_PACKS_DIR = 'packs';

/** 内置包根：随壳分发的只读包目录。 */
export function builtinPacksRoot(packageDir: string): string {
  return join(packageDir, BUILTIN_PACKS_DIR);
}

/** 包从哪来：随壳分发的内置包，还是数据目录里的用户包。 */
export type PackOrigin = 'builtin' | 'user';

/**
 * 同 id 用户包被内置包挡住时的诊断：目录 + 人话原因。
 * 两者总是同时出现，所以合成一个对象而不是两个各自可缺的字段。
 */
export interface ShadowedPack {
  readonly dir: string;
  /** 面板与 list 直接显示的说明（含替换入口）。 */
  readonly reason: string;
}

/** 默认遮挡原因：同 id 冲突时内置包优先，替换只能走 PackManager。 */
export const SHADOWED_BY_BUILTIN =
  '内置包优先，同 id 用户包未生效；替换请走 PackManager（plan(..., { replaceBuiltin: true }) 预览后 apply）';

export interface LoadedPack {
  readonly dir: string;
  readonly playbook: Playbook;
  readonly modules: readonly ModuleManifest[];
  /** 包内相对路径 → 原文；含数据、代码、脚本与沙箱 UI（二进制/未知类型以空文本入列，交校验器拒绝）。 */
  readonly files: ReadonlyMap<string, string>;
  /** 诊断用：本次从内置包还是用户包读出。 */
  readonly origin?: PackOrigin;
  /** 诊断用：同 id 用户包被内置包挡住时的目录与原因。 */
  readonly shadowed?: ShadowedPack;
}

export type PackLoadResult =
  | { readonly ok: true; readonly pack: LoadedPack }
  | { readonly ok: false; readonly reason: string; readonly issues: readonly ValidationIssue[] };

export interface LoadPackOptions {
  readonly dataDir: string;
  /** 配置里的包根；空 = 数据目录下的 humanlike-remake/packs。 */
  readonly packsRoot: string;
  readonly activePack: string;
  /** 内置包根（通常是 builtinPacksRoot(packageDir)）；缺省不读内置包。 */
  readonly builtinPacksRoot?: string;
  /**
   * 预审实现表；缺省用壳的真实目录。生产不传，测试可注入替换实现，
   * 让校验器与运行期看到同一张表（不各判一套）。
   */
  readonly implementations?: ReadonlyMap<string, ImplementationInfo>;
}

/** 一处包位置：解析结果只含真实路径。 */
export interface PackLocation {
  readonly dir: string;
  readonly origin: PackOrigin;
  readonly shadowed?: ShadowedPack;
}

export type PackLocationResult =
  | { readonly ok: true; readonly location: PackLocation }
  | {
      readonly ok: false;
      /** missing：内置与用户目录都没有这个 id；invalid/unreadable：路径或数据目录有问题。 */
      readonly code: 'missing' | 'invalid' | 'unreadable';
      readonly reason: string;
    };

/** 包根：留空用默认位置；相对路径按数据目录解析（不是部署目录，保证落在数据目录内）。 */
export function resolvePacksRoot(dataDir: string, packsRoot: string): string {
  const trimmed = packsRoot.trim();
  if (trimmed === '') return join(dataDir, DATA_NAMESPACE, 'packs');
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(dataDir, trimmed);
}

/**
 * 包根不能压到壳自己的家目录上：已安装列表按目录名扫，
 * 根等于数据目录或壳命名空间时，settings.json / state / collections 会被当成「包」卸载掉。
 * 只放行默认的 <命名空间>/packs（及其子目录），或数据目录内、命名空间之外的子目录。
 */
export function packsRootProblem(dataDir: string, packsRoot: string): string | undefined {
  const root = resolve(resolvePacksRoot(dataDir, packsRoot));
  const dataAbs = resolve(dataDir);
  const namespace = join(dataAbs, DATA_NAMESPACE);
  const defaultRoot = join(namespace, 'packs');
  if (isInsideRoot(defaultRoot, root)) return undefined;
  if (isInsideRoot(namespace, root) || isInsideRoot(root, namespace)) {
    return `包目录压到了壳自己的数据目录上，拒绝使用：${root}；请用默认的 ${defaultRoot}`;
  }
  if (!isInsideRoot(dataAbs, root) || isInsideRoot(root, dataAbs)) {
    return `包目录不在数据目录内，或就是数据目录本身，拒绝使用：${root}`;
  }
  return undefined;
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
 * target 可能尚不存在：先 realpath 最近的存在祖先，再拼上剩余段，判断落点是否在 root 内。
 * 「先守卫、再建目录」用它：不能先 mkdir 再检查真实路径，那时目录已经在根外建好了。
 * 返回拼出的真实落点，供调用方在创建后再核对一次。
 */
export function realTargetInside(
  rootReal: string,
  target: string,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly existing: string } {
  let probe = resolve(target);
  const tail: string[] = [];
  for (;;) {
    const real = realOrUndefined(probe);
    if (real !== undefined) {
      const assembled = tail.length === 0 ? real : join(real, ...tail.reverse());
      return isInsideRoot(rootReal, assembled)
        ? { ok: true, path: assembled }
        : { ok: false, existing: probe };
    }
    const parent = dirname(probe);
    if (parent === probe) return { ok: false, existing: probe };
    tail.push(basename(probe));
    probe = parent;
  }
}

/**
 * 包根下某个 id 目录的真实位置。
 * root 不存在时返回空；目录存在但越出根时返回原因（不返回越界路径）。
 */
type ChildInRoot =
  | { readonly ok: true; readonly dir?: string }
  | { readonly ok: false; readonly reason: string };

function childInRoot(rootReal: string | undefined, id: string, what: string): ChildInRoot {
  if (rootReal === undefined) return { ok: true };
  const dir = join(rootReal, id);
  const real = realOrUndefined(dir);
  if (real === undefined) return { ok: true };
  if (!isInsideRoot(rootReal, real)) {
    return { ok: false, reason: `${what}越出包根，拒绝读取：${dir}` };
  }
  return { ok: true, dir: real };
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
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      byCodePoints(a.name, b.name),
    );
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
      // 只把能进包的内容类别读成文本；二进制/未知扩展名以空文本入列，
      // 让共享校验器按同一份分类表报 E_FILE_TYPE，而不是在这里悄悄跳过。
      const kind = classifyFile(entry.name);
      if (!isPackFileKind(kind)) {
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

/** 读一个包目录（调用方已确定目录存在）；路径守卫与加载器一致。 */
export function readPackDirectory(packDir: string): PackFile[] {
  const real = realpathSync(packDir);
  if (!statSync(real).isDirectory()) throw new Error(`不是包目录：${packDir}`);
  return readPackFiles(real);
}

/** 包声明里的第一个工具 id 问题；工具 id 是授权键的组件，安装前就要拦住。 */
export function toolIdProblemIn(modules: readonly ModuleManifest[]): string | undefined {
  for (const module of modules) {
    for (const tool of module.tools) {
      const problem = toolIdProblem(tool.id);
      if (problem !== undefined) return `模块 ${module.id}：${problem}`;
    }
  }
  return undefined;
}

/** 同 id 冲突时内置包胜出：返回内置包位置，并带上被挡住的用户包与原因。 */
function builtinWins(builtinDir: string, shadowed: string, reason: string): PackLocationResult {
  return { ok: true, location: { dir: builtinDir, origin: 'builtin', shadowed: { dir: shadowed, reason } } };
}

/**
 * 定位当前包：内置包优先，替换台账里指纹一致的用户包例外。
 * 只读，不写任何文件；找不到时区分「真的没有」与「路径/数据目录有问题」。
 *
 * 没有同 id 的内置包时直接用用户包，不读替换台账：台账只决定同 id 冲突时谁生效，
 * 它的损坏不影响这种情形（包内容仍由 loadPack 的静态校验把关）。
 *
 * 已批准的替换不做静默回退：一旦台账批准且指纹一致，用户包就是被选中的包；
 * 它之后校验失败时由 loadPack 报错（含如何恢复内置包），而不是悄悄换回内置包。
 */
export function locatePack(opts: LoadPackOptions): PackLocationResult {
  const activePack = opts.activePack.trim();
  if (activePack === '') {
    return { ok: false, code: 'invalid', reason: '没有启用任何包（activePack 为空）' };
  }
  if (!ACTIVE_PACK_PATTERN.test(activePack)) {
    return { ok: false, code: 'invalid', reason: `包 id 不合法：${activePack}` };
  }

  const dataDirReal = realOrUndefined(opts.dataDir);
  if (dataDirReal === undefined) {
    return { ok: false, code: 'unreadable', reason: `数据目录不可读：${opts.dataDir}` };
  }

  // 用户包根：相对路径按数据目录解析；根必须落在数据目录内。
  const packsRoot = resolvePacksRoot(opts.dataDir, opts.packsRoot);
  const rootProblem = packsRootProblem(opts.dataDir, opts.packsRoot);
  if (rootProblem !== undefined) return { ok: false, code: 'invalid', reason: rootProblem };
  const userRootReal = realOrUndefined(packsRoot);
  if (userRootReal !== undefined && !isInsideRoot(dataDirReal, userRootReal)) {
    return { ok: false, code: 'invalid', reason: `包目录不在数据目录内，拒绝读取：${packsRoot}` };
  }
  const user = childInRoot(userRootReal, activePack, '包目录');
  if (!user.ok) return { ok: false, code: 'invalid', reason: user.reason };

  // 内置包根：程序目录，只读；同样做 realpath 前缀守卫。
  const builtinRootRaw = opts.builtinPacksRoot?.trim() ?? '';
  const builtinRootReal = builtinRootRaw === '' ? undefined : realOrUndefined(resolve(builtinRootRaw));
  const builtin = childInRoot(builtinRootReal, activePack, '内置包目录');
  if (!builtin.ok) return { ok: false, code: 'invalid', reason: builtin.reason };

  if (user.dir === undefined) {
    if (builtin.dir === undefined) {
      return { ok: false, code: 'missing', reason: `包不存在：${activePack}` };
    }
    return { ok: true, location: { dir: builtin.dir, origin: 'builtin' } };
  }
  const userDir = user.dir;
  if (builtin.dir === undefined) {
    return { ok: true, location: { dir: userDir, origin: 'user' } };
  }

  // 同 id：默认内置包优先。只有台账里批准过、内容指纹一致、且内置包没变时才替换。
  const builtinDir = builtin.dir;
  const snapshot = readOverrides(opts.dataDir);
  const record = snapshot.overrides[activePack];
  if (record === undefined) {
    const reason =
      snapshot.error === undefined
        ? SHADOWED_BY_BUILTIN
        : `${SHADOWED_BY_BUILTIN}（替换台账不可用：${snapshot.error}）`;
    return builtinWins(builtinDir, userDir, reason);
  }

  let userFiles: PackFile[];
  try {
    userFiles = readPackFiles(userDir);
  } catch (error) {
    return builtinWins(
      builtinDir,
      userDir,
      `用户包读取失败，沿用内置包：${messageOf(error)}。修好用户包或删除替换记录后重试`,
    );
  }
  if (fingerprintFiles(userFiles) !== record.fingerprint) {
    return builtinWins(
      builtinDir,
      userDir,
      '用户包内容与已批准的替换不一致（指纹不符），沿用内置包；请重新预览并确认',
    );
  }

  // 内置包变化后，旧批准不再代表用户看过的那一份：要求重新预览确认。
  let builtinFingerprint: string;
  try {
    builtinFingerprint = fingerprintFiles(readPackFiles(builtinDir));
  } catch (error) {
    return builtinWins(
      builtinDir,
      userDir,
      `内置包读取失败，无法核对替换批准，沿用内置包：${messageOf(error)}`,
    );
  }
  if (record.builtin.fingerprint !== builtinFingerprint) {
    return builtinWins(
      builtinDir,
      userDir,
      `内置包内容已变化（批准时 ${record.builtin.version}，现在已不同），旧替换批准失效：请重新预览并确认`,
    );
  }
  return { ok: true, location: { dir: userDir, origin: 'user' } };
}

/**
 * 加载并静态校验当前包。任何一步失败都返回 ok:false：
 * 不挂载、不注入、exec 不返回数据；原因留给面板显示。
 */
export function loadPack(opts: LoadPackOptions): PackLoadResult {
  const fail = (reason: string, issues: readonly ValidationIssue[] = []): PackLoadResult =>
    ({ ok: false, reason, issues });

  const activePack = opts.activePack.trim();
  const located = locatePack(opts);
  if (!located.ok) return fail(located.reason);

  const packDirReal = located.location.dir;
  let files: PackFile[];
  try {
    files = readPackFiles(packDirReal);
  } catch (error) {
    return fail(messageOf(error));
  }

  const result = validatePack(
    { files },
    { implementations: opts.implementations ?? IMPLEMENTATION_INFOS },
  );
  if (!result.ok) {
    // 被选中的是「批准过的用户替换」时说明怎么回到内置包；普通用户包不加这句。
    const approvedReplacement =
      located.location.origin === 'user' && readOverrides(opts.dataDir).overrides[activePack] !== undefined;
    const hint = approvedReplacement
      ? `（当前是同 id 用户包替换内置包；要回到内置包，请删除替换台账里的 ${activePack} 记录）`
      : '';
    // 第一条问题直接写进原因：灯上只说「N 处」的话，操作者看不出到底哪儿不对。
    const first = result.issues[0];
    const detail = first === undefined ? '' : `：${first.message}`;
    return fail(`包 ${activePack} 校验失败（${result.issues.length} 处）${detail}${hint}`, result.issues);
  }
  if (result.playbook.id !== activePack) {
    return fail(
      `包目录 ${activePack} 里的清单 id 是 ${result.playbook.id}，与启用的包 id 不一致；拒绝挂载`,
    );
  }
  // 工具 id 是授权键的组件：字符集在这里一次限死，运行时不靠转义兜底。
  const toolProblem = toolIdProblemIn(result.modules);
  if (toolProblem !== undefined) return fail(`包 ${activePack} 的${toolProblem}`);

  const { shadowed } = located.location;
  return {
    ok: true,
    pack: {
      dir: packDirReal,
      playbook: result.playbook,
      modules: result.modules,
      files: new Map(files.map((file) => [file.path, file.text] as const)),
      origin: located.location.origin,
      ...(shadowed === undefined ? {} : { shadowed }),
    },
  };
}
