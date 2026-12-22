/**
 * 模板版柜：<dataDir>/humanlike-remake/template-registry.json。
 *
 * 认版靠指纹，不靠名字。版号 `<包 id>:<模板名>` 只给人看；同一块版的判据是
 * 整份文件集合的内容哈希（共享包算，路径与正文都进哈希）。
 *
 * 三种认版结果：同一块版（版号同、指纹同）用已有的，不问；同名不同版（版号同、
 * 指纹不同）摆出来让用户选，不静默挑一个也不静默覆盖；新的一块版登记进版柜。
 * 换版不是冲突：旧版留着，引用方可以按指纹钉住它，不静默失效。
 *
 * 内置 minimal / family 不属于任何包，不可登记也不可覆盖。
 * 登记全程只读包内文件、不执行包内任何内容；撤销登记只删版柜条目，不删包文件。
 * 记录只存包 id、版号、指纹、路径与时间：不含凭据，也不含带令牌的网址。
 *
 * 文件坏掉时按「空版柜」处理并带回原因；写入前调用方必须确认没有读错误，
 * 否则会覆盖一份看不懂的旧记录。
 */
import { join } from 'node:path';
import {
  parseTemplateRef,
  templateRefText,
  type TemplateDeclaration,
} from 'humanlike-playbook-schema';
import { readJsonFile, writeJsonFile } from '../io.ts';
import { DATA_NAMESPACE } from '../identity.ts';
import { byCodePoints, isRecord } from '../util.ts';
import { isFingerprint } from './fingerprint.ts';
import { isSemver } from './semver.ts';

/** 版柜里的一块版。同一个版号可以有多块版，各按指纹区分。 */
export interface TemplateVersion {
  readonly ref: string;
  readonly packId: string;
  readonly name: string;
  /** 声明里写的 semver，只供人读；生效判据是 fingerprint。 */
  readonly version: string;
  readonly fingerprint: string;
  /** 包内相对路径，稳定排序。 */
  readonly files: readonly string[];
  readonly registeredAt: string;
}

export interface TemplateRegistry {
  readonly versions: readonly TemplateVersion[];
  /** 版号 → 钉住的指纹。没有记录的版号用最新登记的那块。 */
  readonly pins: Readonly<Record<string, string>>;
}

export interface TemplateRegistrySnapshot {
  readonly registry: TemplateRegistry;
  readonly error?: string;
}

export const EMPTY_TEMPLATE_REGISTRY: TemplateRegistry = { versions: [], pins: {} };

export function templateRegistryPath(dataDir: string): string {
  return join(dataDir, DATA_NAMESPACE, 'template-registry.json');
}

function isRegistryVersion(value: unknown): value is TemplateVersion {
  if (!isRecord(value)) return false;
  const ref = parseTemplateRef(value['ref']);
  if (ref === undefined || ref.packId === null) return false;
  return (
    value['packId'] === ref.packId &&
    value['name'] === ref.name &&
    isSemver(value['version']) &&
    isFingerprint(value['fingerprint']) &&
    Array.isArray(value['files']) &&
    value['files'].length > 0 &&
    value['files'].every((path) => typeof path === 'string' && path !== '') &&
    typeof value['registeredAt'] === 'string' &&
    value['registeredAt'] !== ''
  );
}

/** 读版柜；任何一条记录坏掉都按整份不可用处理（不猜哪条可信）。 */
export function readTemplateRegistry(dataDir: string): TemplateRegistrySnapshot {
  const read = readJsonFile(templateRegistryPath(dataDir));
  if (!read.ok) {
    return read.missing
      ? { registry: EMPTY_TEMPLATE_REGISTRY }
      : { registry: EMPTY_TEMPLATE_REGISTRY, error: `模板版柜不可读：${read.reason}` };
  }
  if (!isRecord(read.value)) {
    return { registry: EMPTY_TEMPLATE_REGISTRY, error: '模板版柜不是对象' };
  }
  if (read.value['formatVersion'] !== undefined && read.value['formatVersion'] !== 1) {
    return {
      registry: EMPTY_TEMPLATE_REGISTRY,
      error: `模板版柜的格式版本不受支持：${String(read.value['formatVersion'])}（当前只认 1）`,
    };
  }
  const rawVersions = read.value['versions'];
  if (rawVersions === undefined) return { registry: EMPTY_TEMPLATE_REGISTRY };
  if (!Array.isArray(rawVersions)) {
    return { registry: EMPTY_TEMPLATE_REGISTRY, error: '模板版柜的 versions 必须是数组' };
  }
  const versions: TemplateVersion[] = [];
  const seen = new Set<string>();
  for (const item of rawVersions) {
    if (!isRegistryVersion(item)) {
      return { registry: EMPTY_TEMPLATE_REGISTRY, error: '模板版柜里有损坏的记录' };
    }
    const key = `${item.ref}\u0000${item.fingerprint}`;
    if (seen.has(key)) {
      return { registry: EMPTY_TEMPLATE_REGISTRY, error: `模板版柜里有重复的一块版：${item.ref}` };
    }
    seen.add(key);
    versions.push({
      ref: item.ref,
      packId: item.packId,
      name: item.name,
      version: item.version,
      fingerprint: item.fingerprint,
      files: [...item.files],
      registeredAt: item.registeredAt,
    });
  }
  const rawPins = read.value['pins'];
  if (rawPins !== undefined && !isRecord(rawPins)) {
    return { registry: EMPTY_TEMPLATE_REGISTRY, error: '模板版柜的 pins 必须是对象' };
  }
  const pins: Record<string, string> = {};
  for (const [ref, fingerprint] of Object.entries(rawPins ?? {})) {
    const parsed = parseTemplateRef(ref);
    if (parsed === undefined || parsed.packId === null || !isFingerprint(fingerprint)) {
      return { registry: EMPTY_TEMPLATE_REGISTRY, error: `模板版柜里有损坏的钉版记录：${ref}` };
    }
    if (!seen.has(`${ref}\u0000${fingerprint}`)) {
      return {
        registry: EMPTY_TEMPLATE_REGISTRY,
        error: `钉住的版不在版柜里：${ref}（指纹 ${fingerprint.slice(0, 8)}）`,
      };
    }
    pins[ref] = fingerprint;
  }
  return { registry: { versions, pins } };
}

/** 写版柜；调用方必须已确认没有读错误，否则会覆盖看不懂的旧内容。 */
export function writeTemplateRegistry(dataDir: string, registry: TemplateRegistry): void {
  writeJsonFile(templateRegistryPath(dataDir), {
    formatVersion: 1,
    versions: registry.versions.map((item) => ({ ...item, files: [...item.files] })),
    pins: { ...registry.pins },
  });
}

/* ── 认版 ───────────────────────────────────────────────────────── */

/** 同一块版 / 同名不同版 / 新的一块版。 */
export type TemplateMatch = 'same' | 'conflict' | 'fresh';

export interface TemplateCandidate {
  readonly ref: string;
  readonly packId: string;
  readonly name: string;
  readonly version: string;
  readonly fingerprint: string;
  readonly files: readonly string[];
  readonly match: TemplateMatch;
  /** 同名不同版时摆出来的已有版；同一块版时就是它自己。 */
  readonly existing: readonly TemplateVersion[];
  readonly lines: readonly string[];
}

/** 一个版号下的全部版，新的在前（登记时间倒序，同时间按指纹）。 */
export function versionsOfRef(registry: TemplateRegistry, ref: string): TemplateVersion[] {
  return registry.versions
    .filter((item) => item.ref === ref)
    .sort((a, b) =>
      a.registeredAt === b.registeredAt
        ? byCodePoints(a.fingerprint, b.fingerprint)
        : byCodePoints(b.registeredAt, a.registeredAt),
    );
}

/** 版号当前生效的那块版：钉住优先，否则最新登记的那块。 */
export function activeVersion(
  registry: TemplateRegistry,
  ref: string,
): TemplateVersion | undefined {
  const versions = versionsOfRef(registry, ref);
  const pinned = registry.pins[ref];
  if (pinned === undefined) return versions[0];
  return versions.find((item) => item.fingerprint === pinned) ?? versions[0];
}

/**
 * 把包里的声明与版柜比一遍。只读：不写盘，也不执行包内任何内容。
 * 内置版名在共享包的静态闸里就被拒了，这里再挡一次，避免旧数据绕过。
 */
export function templateCandidates(
  packId: string,
  declarations: readonly TemplateDeclaration[],
  registry: TemplateRegistry,
): TemplateCandidate[] {
  const out: TemplateCandidate[] = [];
  for (const declaration of declarations) {
    const ref = templateRefText(packId, declaration.name);
    const parsed = parseTemplateRef(ref);
    if (parsed === undefined || parsed.packId === null) continue;
    const existing = versionsOfRef(registry, ref);
    const same = existing.find((item) => item.fingerprint === declaration.fingerprint);
    const match: TemplateMatch =
      same !== undefined ? 'same' : existing.length > 0 ? 'conflict' : 'fresh';
    const short = declaration.fingerprint.slice(0, 8);
    const lines =
      match === 'same'
        ? [`版号 ${ref}：同一块版（指纹 ${short}），已在版柜里，不问你。`]
        : match === 'fresh'
          ? [
              `版号 ${ref}：新的一块版（指纹 ${short}，${declaration.files.length} 个文件）。`,
              '登记只读包内文件，不执行包内任何内容。撤销登记只删版柜条目，不删包文件。',
            ]
          : [
              `版号 ${ref}：同名不同版。新的是指纹 ${short}（${declaration.files.length} 个文件）。`,
              ...existing.map(
                (item) =>
                  `已有：指纹 ${item.fingerprint.slice(0, 8)}，${item.files.length} 个文件，登记于 ${item.registeredAt}${
                    registry.pins[ref] === item.fingerprint ? '（已钉住）' : ''
                  }`,
              ),
              '不替你选：登记新版会把旧版留在版柜里，引用方可以按指纹钉住旧版。',
            ];
    out.push({
      ref,
      packId,
      name: declaration.name,
      version: declaration.version,
      fingerprint: declaration.fingerprint,
      files: [...declaration.files],
      match,
      existing,
      lines,
    });
  }
  return out;
}

/** 登记一块版（纯函数）。同一块版已在版柜里时原样返回，不重复登记。 */
export function withTemplateVersion(
  registry: TemplateRegistry,
  candidate: TemplateCandidate,
  registeredAt: string,
): TemplateRegistry {
  if (registry.versions.some((item) => item.ref === candidate.ref && item.fingerprint === candidate.fingerprint)) {
    return registry;
  }
  return {
    versions: [
      ...registry.versions,
      {
        ref: candidate.ref,
        packId: candidate.packId,
        name: candidate.name,
        version: candidate.version,
        fingerprint: candidate.fingerprint,
        files: [...candidate.files],
        registeredAt,
      },
    ],
    pins: registry.pins,
  };
}

/**
 * 撤销登记（纯函数）：只删版柜条目，不删包文件。
 * 给了指纹就只撤那一块；不给就撤这个版号下的全部版。钉版记录跟着清掉。
 */
export function withoutTemplateVersion(
  registry: TemplateRegistry,
  ref: string,
  fingerprint?: string,
): TemplateRegistry {
  const versions = registry.versions.filter(
    (item) => item.ref !== ref || (fingerprint !== undefined && item.fingerprint !== fingerprint),
  );
  const pins = { ...registry.pins };
  const stillThere = versions.some((item) => item.ref === ref);
  if (!stillThere) delete pins[ref];
  else if (pins[ref] !== undefined && !versions.some((item) => item.ref === ref && item.fingerprint === pins[ref])) {
    delete pins[ref];
  }
  return { versions, pins };
}

/** 钉住一块版（纯函数）。指纹必须在版柜里，否则原样返回，由调用方报错。 */
export function withTemplatePin(
  registry: TemplateRegistry,
  ref: string,
  fingerprint: string,
): TemplateRegistry {
  if (!registry.versions.some((item) => item.ref === ref && item.fingerprint === fingerprint)) {
    return registry;
  }
  return { versions: registry.versions, pins: { ...registry.pins, [ref]: fingerprint } };
}

/** 解除钉版（纯函数）：回到「用最新登记的那块」。 */
export function withoutTemplatePin(registry: TemplateRegistry, ref: string): TemplateRegistry {
  const pins = { ...registry.pins };
  delete pins[ref];
  return { versions: registry.versions, pins };
}