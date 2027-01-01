/**
 * 墓碑台账（抑制表）：删除之后，正文再也不能借任何备份回来。
 *
 * 为什么不是裸散列：墓碑本身就是「这份数据曾存在过」的旁证。裸 sha256 可以对着
 * 候选正文离线穷举（聊天短句的熵很低），确认某人说过某句话。这里用**分包密钥的
 * HMAC 子密钥**，并且只存 HMAC 后的范围标签，不存明文的群号、账号或正文。
 *
 * 密钥来源与完整性签名同一个主密钥（宿主 secret 优先，其次 0600 本地密钥文件），
 * 再做域分离：tombstone = HMAC(master, 'humanlike-remake/tombstone/v1')。
 * 拿不到主密钥时 fail-closed：拒绝记墓碑、拒绝导入恢复。
 *
 * 文件位置：<dataDir>/humanlike-remake/suppression.json，文件级 RecordIntegrity 签名。
 * 它**不随包导出**：只随删除凭据（同一份密钥 + 这个文件）一起备份/迁移。
 *
 * 不可验证的墓碑 fail-closed：
 * - 换机/丢密钥后，旧墓碑的 mac 验不过，idMac 也就对不上任何东西；
 * - 这时 restoreGate() 拒绝导入任何旧备份，直到先恢复原来的密钥。
 *   宁可不让用户导入，也不让已删除的正文借备份复活。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { statSync } from 'node:fs';
import { formatScope, type ScopeDescriptor } from 'humanlike-playbook-schema';
import type { SuppressionTarget } from './data-plane.ts';
import { integrityError, type RecordIntegrity } from './integrity.ts';
import { readJsonFile, writeJsonFile } from './io.ts';
import { DEFAULT_PACK_ID } from './presets.ts';
import { LEGACY_FAMILY_PACK_IDS } from './state.ts';
import { isRecord, stableJson } from './util.ts';

/** 端口与实现共用同一份目标形状（module 字段见 data-plane.ts），不再各写一份。 */
export type { SuppressionTarget };

/** 抑制表文件名（在 <dataDir>/humanlike-remake 下）。 */
export const SUPPRESSION_FILE = 'suppression.json';

/** 墓碑上限：到顶后不再接受新墓碑，并标记 truncated（恢复闸从此拒绝导入）。 */
export const TOMBSTONE_CAP = 50_000;

/** 一条墓碑的格式版本。 */
const TOMBSTONE_VERSION = 1;

/** 密钥来源：与完整性密钥同一份主密钥，域分离后使用。 */
type TombstoneKeySource = 'host-secret' | 'local-file' | 'absent';

export interface TombstoneKey {
  readonly key: Buffer | undefined;
  readonly source: TombstoneKeySource;
}

/** 从主密钥派生墓碑子密钥；主密钥缺失时保留 undefined（调用方 fail-closed）。 */
export function deriveTombstoneKey(
  master: Buffer | undefined,
  source: Exclude<TombstoneKeySource, 'absent'>,
): TombstoneKey {
  if (master === undefined) return { key: undefined, source: 'absent' };
  return {
    key: createHmac('sha256', master).update('humanlike-remake/tombstone/v1').digest(),
    source,
  };
}

/**
 * 一条墓碑：只有 HMAC，没有明文。
 * - idMac：原记录 id 的 HMAC（重导旧备份时 id 还是那个 id）；
 * - contentMac：正文 + 范围标签的 HMAC（同一条正文换个 id 再导回来也挡得住）；
 * - scopeMac：范围标签的 HMAC（面板统计只说「几条」，不回显群号/账号）；
 * - mac：整条墓碑自己的 HMAC（防篡改；验不过的墓碑仍按 fail-closed 参与压制）。
 */
export interface TombstoneEntry {
  readonly v: typeof TOMBSTONE_VERSION;
  readonly idMac: string;
  readonly contentMac?: string;
  readonly scopeMac: string;
  readonly at: number;
  readonly mac: string;
}

interface SuppressionFile {
  version: 1;
  entries: TombstoneEntry[];
  /** 到过上限、丢了最老的墓碑：恢复闸从此拒绝导入。 */
  truncatedAt?: number;
  integrity?: { version: 1; algorithm: 'hmac-sha256' };
  mac?: string;
}

export interface SuppressionVerdict {
  readonly suppressed: boolean;
  /** 压制的原因或无法比对的原因（给人看，不含正文）。 */
  readonly reason?: string;
}

export interface TombstoneStatus {
  readonly path: string;
  readonly count: number;
  readonly verified: number;
  readonly unverifiable: number;
  readonly truncated: boolean;
  readonly keyAvailable: boolean;
  readonly keySource: TombstoneKeySource;
  readonly problem: string | null;
}

interface TombstoneLedgerOptions {
  readonly path: string;
  readonly key: TombstoneKey;
  /** 台账完整性：与其它台账同一套 HMAC；给了就签名并核签。 */
  readonly integrity?: RecordIntegrity;
  /** 成功落盘后的通知（基线更新）。 */
  readonly onWrite?: () => void;
  /** 时间来源；缺省系统时钟。 */
  readonly now?: () => Date;
}

/** #117 并入默认包的五个旧家族包 id（复用 state.ts 的单一来源，去重）。 */
const LEGACY_FAMILY_PACKS: readonly string[] = [...new Set(Object.values(LEGACY_FAMILY_PACK_IDS))];

/**
 * #117：五个家族包并入默认包后，旧墓碑仍按旧家族包 id 绑定范围。
 * 默认包的作用域除新包身份外，再按调用方模块对应的旧家族包身份算一份；
 * 传了 module 就只认那个模块自己家族的旧包（各模块状态在旧包里独立编号、
 * 正文也互不相干：corpus 的删除记录不能借同文压制 memory 的记录）；
 * 没传 module 的调用方（来源未知）保守起见仍按五个旧家族包各算一份。
 * 其它包/其它作用域保持原样，避免跨包误命中。
 */
function scopeIdentitiesOf(scope: ScopeDescriptor, module?: string): readonly ScopeDescriptor[] {
  if (scope.pack !== DEFAULT_PACK_ID) return [scope];
  const familyPacks =
    module !== undefined && Object.hasOwn(LEGACY_FAMILY_PACK_IDS, module)
      ? [LEGACY_FAMILY_PACK_IDS[module]!]
      : LEGACY_FAMILY_PACKS;
  return [
    scope,
    ...familyPacks.filter((pack) => pack !== DEFAULT_PACK_ID).map((pack) => ({
      ...scope,
      pack,
    })),
  ];
}

/** 正文归一：与记录清洗同口径（空白折叠），不改变大小写或标点。 */
const normalizeBody = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** 十六进制 mac 的常数时间比较；长度不同直接不等。 */
function sameMac(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

export class TombstoneLedger {
  readonly path: string;
  private readonly key: Buffer | undefined;
  private readonly keySource: TombstoneKeySource;
  private readonly integrity: RecordIntegrity | undefined;
  private readonly onWrite: (() => void) | undefined;
  private readonly now: () => Date;
  /** 读缓存：按文件 mtime+size 失效；检索会对每条记录问一次，不能每次都读盘。 */
  private cache:
    | {
        readonly stamp: string;
        readonly entries: readonly TombstoneEntry[];
        readonly truncated: boolean;
        readonly problem?: string;
      }
    | undefined;

  constructor(options: TombstoneLedgerOptions) {
    this.path = options.path;
    this.key = options.key.key;
    this.keySource = options.key.source;
    this.integrity = options.integrity;
    this.onWrite = options.onWrite;
    this.now = options.now ?? (() => new Date());
  }

  /* ── HMAC ─────────────────────────────────────────────────────── */

  private requireKey(): Buffer {
    if (this.key === undefined) {
      throw new Error(
        '墓碑台账不可用：没有主密钥。删除与导出恢复需要可验证的墓碑；请先在部署里配置宿主 secret（HUMANLIKE_INTEGRITY_KEY）后重启。',
      );
    }
    return this.key;
  }

  private hmac(label: string, value: string): string {
    return createHmac('sha256', this.requireKey())
      .update(`${label}\u0000${value}`)
      .digest('hex');
  }

  // id 按作用域绑定：各包的模块状态各自从 m1/e1/s1 起编号，不带作用域会互相压制。
  private idMacOf(id: string, scope: ScopeDescriptor): string {
    return this.hmac('id/v2', `${formatScope(scope)}\u0000${id}`);
  }

  /** 旧档（v1）的 idMac 不带作用域，也无法重算：只用于比对已有条目。 */
  private legacyIdMacOf(id: string): string {
    return this.hmac('id/v1', id);
  }

  private contentMacOf(text: string, scope: ScopeDescriptor): string {
    return this.hmac('content/v1', `${normalizeBody(text)}\u0000${formatScope(scope)}`);
  }

  private scopeMacOf(scope: ScopeDescriptor): string {
    return this.hmac('scope/v1', formatScope(scope));
  }

  private entryMacOf(entry: Omit<TombstoneEntry, 'mac'>): string {
    return this.hmac('entry/v1', stableJson(entry));
  }

  private verified(entry: TombstoneEntry): boolean {
    if (this.key === undefined) return false;
    const { mac, ...body } = entry;
    return sameMac(mac, this.entryMacOf(body));
  }

  /* ── 文件 ─────────────────────────────────────────────────────── */

  private readFile(): { readonly entries: readonly TombstoneEntry[]; readonly truncated: boolean; readonly problem?: string } {
    const stat = statSync(this.path, { throwIfNoEntry: false });
    if (stat === undefined) {
      this.cache = undefined;
      return { entries: [], truncated: false };
    }
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    if (this.cache !== undefined && this.cache.stamp === stamp) {
      return this.cache;
    }
    const parsed = this.readFileUncached();
    this.cache = { stamp, ...parsed };
    return parsed;
  }

  private readFileUncached(): { readonly entries: readonly TombstoneEntry[]; readonly truncated: boolean; readonly problem?: string } {
    const read = readJsonFile(this.path);
    if (!read.ok) {
      return read.missing
        ? { entries: [], truncated: false }
        : { entries: [], truncated: false, problem: `抑制表不可读：${read.reason}` };
    }
    const value = read.value;
    if (!isRecord(value)) {
      return { entries: [], truncated: false, problem: '抑制表顶层必须是对象' };
    }
    const rawEntries = value['entries'];
    if (!Array.isArray(rawEntries)) {
      return { entries: [], truncated: false, problem: '抑制表的 entries 必须是数组' };
    }
    if (this.integrity !== undefined) {
      const verdict = this.integrity.verify(value);
      if (verdict === 'invalid') {
        return {
          entries: [],
          truncated: false,
          problem: integrityError(
            '抑制表的签名不符（文件被改过）',
            '从删除凭据备份里恢复 suppression.json 与同一份密钥；不要删掉它再导入旧数据',
          ),
        };
      }
      if (verdict === 'missing' && rawEntries.length > 0) {
        return {
          entries: [],
          truncated: false,
          problem: integrityError(
            '抑制表没有签名',
            '从删除凭据备份里恢复 suppression.json 与同一份密钥',
          ),
        };
      }
    }
    const entries: TombstoneEntry[] = [];
    for (const item of rawEntries) {
      const entry = this.parseEntry(item);
      if (entry === undefined) {
        return { entries: [], truncated: false, problem: '抑制表里有损坏的墓碑：整份拒绝，不跳过' };
      }
      entries.push(entry);
    }
    const truncatedAt = value['truncatedAt'];
    return {
      entries,
      truncated: typeof truncatedAt === 'number',
    };
  }

  private parseEntry(value: unknown): TombstoneEntry | undefined {
    if (!isRecord(value)) return undefined;
    const idMac = value['idMac'];
    const contentMac = value['contentMac'];
    const scopeMac = value['scopeMac'];
    const at = value['at'];
    const mac = value['mac'];
    if (value['v'] !== TOMBSTONE_VERSION) return undefined;
    if (typeof idMac !== 'string' || !/^[0-9a-f]{64}$/.test(idMac)) return undefined;
    if (contentMac !== undefined && (typeof contentMac !== 'string' || !/^[0-9a-f]{64}$/.test(contentMac))) {
      return undefined;
    }
    if (typeof scopeMac !== 'string' || !/^[0-9a-f]{64}$/.test(scopeMac)) return undefined;
    if (typeof at !== 'number' || !Number.isFinite(at)) return undefined;
    if (typeof mac !== 'string' || !/^[0-9a-f]{64}$/.test(mac)) return undefined;
    return {
      v: TOMBSTONE_VERSION,
      idMac,
      ...(contentMac === undefined ? {} : { contentMac }),
      scopeMac,
      at,
      mac,
    };
  }

  private writeFile(entries: readonly TombstoneEntry[], truncatedAt?: number): void {
    const body: SuppressionFile = {
      version: 1,
      entries: [...entries],
      ...(truncatedAt === undefined ? {} : { truncatedAt }),
    };
    const value =
      this.integrity === undefined
        ? body
        : this.integrity.sign({
            ...body,
            integrity: { version: 1 as const, algorithm: 'hmac-sha256' as const },
          });
    writeJsonFile(this.path, value);
    this.cache = undefined;
    this.onWrite?.();
  }

  /* ── 对外 ─────────────────────────────────────────────────────── */

  /**
   * 记一条墓碑并落盘。没有密钥、文件损坏或已到上限时抛错：
   * 删除动作的调用方据此如实回报「删除已生效，但墓碑没能记下」。
   */
  record(target: SuppressionTarget): TombstoneEntry {
    this.requireKey();
    const file = this.readFile();
    if (file.problem !== undefined) throw new Error(`抑制表不可用：${file.problem}`);
    if (file.truncated) {
      throw new Error('抑制表已到上限并截断过：不再接受新墓碑；先备份并归档旧抑制表。');
    }
    const body: Omit<TombstoneEntry, 'mac'> = {
      v: TOMBSTONE_VERSION,
      idMac: this.idMacOf(target.id, target.scope),
      ...(target.text === undefined ? {} : { contentMac: this.contentMacOf(target.text, target.scope) }),
      scopeMac: this.scopeMacOf(target.scope),
      at: this.now().getTime(),
    };
    const entry: TombstoneEntry = { ...body, mac: this.entryMacOf(body) };
    const entries = [...file.entries, entry];
    if (entries.length > TOMBSTONE_CAP) {
      // 保留最新的一批，但标记截断：恢复闸从此拒绝导入，截断不会变成复活漏洞。
      this.writeFile(entries.slice(-TOMBSTONE_CAP), this.now().getTime());
      throw new Error('抑制表已到上限：已标记截断，之后拒绝导入旧备份；请归档抑制表。');
    }
    this.writeFile(entries);
    return entry;
  }

  /** 现在能不能记墓碑：没有密钥、文件损坏或已截断时给出原因。 */
  canRecord(): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    if (this.key === undefined) {
      return {
        ok: false,
        reason:
          '没有主密钥：墓碑记不下。删除仍会执行，但之后会拒绝导入旧备份；请在部署里配置宿主 secret（HUMANLIKE_INTEGRITY_KEY）。',
      };
    }
    const file = this.readFile();
    if (file.problem !== undefined) return { ok: false, reason: file.problem };
    if (file.truncated) return { ok: false, reason: '抑制表曾截断：不再接受新墓碑' };
    return { ok: true };
  }

  /**
   * 这条数据是否被压制。
   * 文件损坏/没有密钥时返回 false + reason（不谎称已压制），而恢复闸会拒绝导入。
   * 验不过自身 mac 的墓碑仍参与比对：不可验证时按压制处理，宁可挡住也不复活。
   */
  isSuppressed(target: SuppressionTarget): SuppressionVerdict {
    if (this.key === undefined) {
      return { suppressed: false, reason: '没有主密钥，无法比对墓碑' };
    }
    const file = this.readFile();
    if (file.problem !== undefined) {
      return { suppressed: false, reason: file.problem };
    }
    const scopes = scopeIdentitiesOf(target.scope, target.module);
    const currentScope = scopes[0]!;
    const legacyFamilyScopes = scopes.slice(1);
    const idMac = this.idMacOf(target.id, currentScope);
    const legacyFamilyIdMacs = legacyFamilyScopes.map((scope) => this.idMacOf(target.id, scope));
    // 旧版墓碑的 idMac 不依赖作用域：只算一次，用于比对已有条目。
    const legacyIdMac = this.legacyIdMacOf(target.id);
    const contentMac =
      target.text === undefined ? undefined : this.contentMacOf(target.text, currentScope);
    const text = target.text;
    const legacyFamilyContentMacs =
      text === undefined ? [] : legacyFamilyScopes.map((scope) => this.contentMacOf(text, scope));
    for (const entry of file.entries) {
      if (sameMac(entry.idMac, idMac)) return { suppressed: true, reason: '同一 id 已被删除' };
      if (legacyFamilyIdMacs.some((mac) => sameMac(entry.idMac, mac))) {
        return { suppressed: true, reason: '同一 id 已被删除（旧家族包身份）' };
      }
      // 旧版墓碑认不出作用域：宁可多挡一条，也不让已删内容复活。
      if (sameMac(entry.idMac, legacyIdMac)) {
        return { suppressed: true, reason: '同一 id 已被删除（旧版墓碑，未分作用域）' };
      }
      const entryContentMac = entry.contentMac;
      if (contentMac !== undefined && entryContentMac !== undefined && sameMac(entryContentMac, contentMac)) {
        return { suppressed: true, reason: '同一正文在同一范围里已被删除' };
      }
      if (
        entryContentMac !== undefined &&
        legacyFamilyContentMacs.some((mac) => sameMac(entryContentMac, mac))
      ) {
        return { suppressed: true, reason: '同一正文在同一范围里已被删除（旧家族包身份）' };
      }
    }
    return { suppressed: false };
  }

  /**
   * 恢复闸：导入旧备份之前必须过这一关。
   * 只有「有密钥、文件可验证、未截断、所有墓碑都验得过」时才放行。
   */
  restoreGate(): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    const checked = this.restorableEntries();
    return checked.ok ? { ok: true } : checked;
  }

  /** 一次同步恢复共用一份经过验证的索引。只暴露查询，不跨恢复缓存，也不暴露条目。 */
  restoreLookup() {
    const checked = this.restorableEntries();
    if (!checked.ok) return checked;
    const ids = new Set<string>();
    const contents = new Set<string>();
    for (const entry of checked.entries) {
      ids.add(entry.idMac);
      if (entry.contentMac !== undefined) contents.add(entry.contentMac);
    }
    return {
      ok: true as const,
      count: checked.entries.length,
      isSuppressed: ({ id, scope, text, module }: SuppressionTarget) =>
        ids.has(this.legacyIdMacOf(id)) ||
        scopeIdentitiesOf(scope, module).some((identity) =>
          ids.has(this.idMacOf(id, identity)) ||
          (text !== undefined && contents.has(this.contentMacOf(text, identity))),
        ),
    };
  }

  private restorableEntries():
    | { readonly ok: true; readonly entries: readonly TombstoneEntry[] }
    | { readonly ok: false; readonly reason: string } {
    if (this.key === undefined) {
      return {
        ok: false,
        reason:
          '没有主密钥，无法验证抑制表：先恢复原来的密钥（HUMANLIKE_INTEGRITY_KEY 对应的那一个），再导入数据。',
      };
    }
    const file = this.readFile();
    if (file.problem !== undefined) return { ok: false, reason: file.problem };
    if (file.truncated) {
      return { ok: false, reason: '抑制表曾被截断：无法确认旧墓碑，拒绝导入旧备份。' };
    }
    const unverifiable = file.entries.filter((entry) => !this.verified(entry)).length;
    if (unverifiable > 0) {
      return {
        ok: false,
        reason:
          `抑制表里有 ${unverifiable} 条墓碑无法用当前密钥验证：先恢复原来的密钥，再导入数据（顺序：密钥 → 数据）。`,
      };
    }
    return { ok: true, entries: file.entries };
  }

  status(): TombstoneStatus {
    const file = this.readFile();
    const verified = this.key === undefined ? 0 : file.entries.filter((entry) => this.verified(entry)).length;
    return {
      path: this.path,
      count: file.entries.length,
      verified,
      unverifiable: file.entries.length - verified,
      truncated: file.truncated,
      keyAvailable: this.key !== undefined,
      keySource: this.keySource,
      problem: file.problem ?? null,
    };
  }

  /** 面板只读：按范围标签统计墓碑数（不回显范围本身，避免重建被删的身份）。 */
  countForScope(scope: ScopeDescriptor): number {
    if (this.key === undefined) return 0;
    // #117：面板统计不分模块家族，把五个旧家族包身份下的墓碑一并计入
    // （统计口径与 isSuppressed 的按模块匹配不同：这里只报数，不做命中判定）；
    // 每条墓碑只有一个 scopeMac，同一条不会重复计数。
    const wanted = scopeIdentitiesOf(scope).map((identity) => this.scopeMacOf(identity));
    const file = this.readFile();
    if (file.problem !== undefined) return 0;
    return file.entries.filter((entry) => wanted.some((mac) => sameMac(entry.scopeMac, mac))).length;
  }
}
