/** 版柜只保存声明和文件指纹。模板内容仍归原包，撤销不会修改原包。 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  MAX_FILES,
  classifyFile,
  isTemplateVersion,
  normalizePath,
  parseTemplateRef,
  templateRefText,
  type TemplateDeclaration,
} from 'humanlike-playbook-schema';
import { DATA_NAMESPACE } from '../identity.ts';
import { readJsonFile, writeJsonFile } from '../io.ts';
import { isRecord } from '../util.ts';
import { isFingerprint } from './fingerprint.ts';

interface TemplateSource extends TemplateDeclaration {
  readonly ref: string;
  readonly packId: string;
}

interface RegisteredTemplate extends TemplateSource {
  readonly registeredAt: string;
}

export interface TemplateCandidate extends TemplateSource {
  readonly previewId: string;
  readonly match: 'same' | 'fresh' | 'conflict';
  readonly existing: readonly RegisteredTemplate[];
  readonly lines: readonly string[];
}

export interface TemplateRegistry {
  readonly formatVersion: 1;
  /** 登记顺序决定默认版本，不能按用户声明的 semver 或机器时钟重排。 */
  readonly versions: readonly RegisteredTemplate[];
  readonly pins: Readonly<Record<string, string>>;
}

function registryPath(dataDir: string): string {
  return join(dataDir, DATA_NAMESPACE, 'templates.json');
}

function validEntry(value: unknown): value is RegisteredTemplate {
  if (!isRecord(value)) return false;
  const ref = parseTemplateRef(value.ref);
  if (ref === undefined || ref.packId === null || ref.packId !== value.packId || ref.name !== value.name) return false;
  if (!isTemplateVersion(value.version) || !isFingerprint(value.fingerprint)) return false;
  if (typeof value.registeredAt !== 'string' || !Number.isFinite(Date.parse(value.registeredAt))) return false;
  const files = value.files;
  if (!Array.isArray(files) || !files.length || files.length > MAX_FILES || new Set(files).size !== files.length) return false;
  return files.every((path: unknown) => {
    if (typeof path !== 'string') return false;
    const normalized = normalizePath(path);
    return normalized.ok && normalized.path === path && classifyFile(path) === 'data';
  });
}

function validRegistry(value: unknown): value is TemplateRegistry {
  if (!isRecord(value) || value.formatVersion !== 1 || !Array.isArray(value.versions) || !isRecord(value.pins)) return false;
  const seen = new Set<string>();
  for (const item of value.versions) {
    if (!validEntry(item)) return false;
    const key = item.ref + '/' + item.fingerprint;
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return Object.entries(value.pins).every(([ref, fp]) => isFingerprint(fp) && seen.has(ref + '/' + fp));
}

export function readTemplateRegistry(dataDir: string): { registry: TemplateRegistry; error?: string } {
  const result = readJsonFile(registryPath(dataDir));
  const empty: TemplateRegistry = { formatVersion: 1, versions: [], pins: {} };
  if (!result.ok && result.missing) return { registry: empty };
  if (!result.ok || !validRegistry(result.value)) {
    return { registry: empty, error: '版柜记录无法读取，请先检查 templates.json。原文件已保留。' };
  }
  return { registry: result.value };
}

export function writeTemplateRegistry(dataDir: string, registry: TemplateRegistry): void {
  if (!validRegistry(registry)) throw new Error('版柜记录不完整，未写入。');
  writeJsonFile(registryPath(dataDir), registry);
}

export function activeVersion(registry: TemplateRegistry, ref: string): RegisteredTemplate | undefined {
  const pin = registry.pins[ref];
  return registry.versions.filter((v) => v.ref === ref && (pin === undefined || v.fingerprint === pin)).at(-1);
}

export function templateCandidates(
  packId: string,
  declarations: readonly TemplateDeclaration[],
  registry: TemplateRegistry,
): TemplateCandidate[] {
  return declarations.map((item) => {
    const ref = templateRefText({ packId, name: item.name });
    const existing = registry.versions.filter((v) => v.ref === ref);
    const same = existing.some((v) => v.fingerprint === item.fingerprint);
    const match = same ? 'same' : existing.length ? 'conflict' : 'fresh';
    const lines = [`包内版本 ${item.version} · ${item.files.length} 个文件 · ${item.fingerprint.slice(0, 12)}`];
    if (same) lines.push('相同文件已登记，保留原记录。');
    if (match === 'conflict') {
      for (const v of existing) lines.push(`已登记 ${v.version} · ${v.files.length} 个文件 · ${v.fingerprint.slice(0, 12)}`);
      lines.push(registry.pins[ref] ? '登记新版后仍使用钉住的版本。' : '登记后默认使用新版，旧版仍可选。');
    }
    // 登记时重新计算。候选、已登记列表或钉版状态任一改变，都需要重新看一遍。
    const previewId = createHash('sha256')
      .update(JSON.stringify([ref, item.version, item.fingerprint, existing, registry.pins[ref] ?? null]))
      .digest('hex');
    return { ...item, ref, packId, existing, match, lines, previewId };
  });
}

export function withTemplateVersion(
  registry: TemplateRegistry,
  candidate: TemplateCandidate,
  registeredAt: string,
): TemplateRegistry {
  const { ref, packId, name, version, fingerprint, files } = candidate;
  if (registry.versions.some((v) => v.ref === ref && v.fingerprint === fingerprint)) return registry;
  const entry = { ref, packId, name, version, fingerprint, files, registeredAt };
  return { ...registry, versions: [...registry.versions, entry] };
}

export function withTemplatePin(registry: TemplateRegistry, ref: string, fingerprint: string): TemplateRegistry {
  if (!registry.versions.some((v) => v.ref === ref && v.fingerprint === fingerprint)) return registry;
  return { ...registry, pins: { ...registry.pins, [ref]: fingerprint } };
}

export function withoutTemplatePin(registry: TemplateRegistry, ref: string): TemplateRegistry {
  const pins = { ...registry.pins };
  delete pins[ref];
  return { ...registry, pins };
}

export function withoutTemplateVersion(registry: TemplateRegistry, ref: string, fingerprint?: string): TemplateRegistry {
  const versions = registry.versions.filter((v) => v.ref !== ref || (fingerprint !== undefined && v.fingerprint !== fingerprint));
  const next = { ...registry, versions };
  return fingerprint === undefined || registry.pins[ref] === fingerprint ? withoutTemplatePin(next, ref) : next;
}
