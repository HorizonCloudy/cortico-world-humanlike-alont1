/**
 * 启动基线：把「上次记住的世界」与「这次启动看到的世界」比一比。
 *
 * 记录这些哈希：worlds.<id> 配置段、settings.json、pending.json、overrides.json、
 * 回执/防护/隔离/信任锚/主动联系台账、抑制表与导出审计、已挂载包清单。
 * 本面板自己的写入会即时更新基线（noteWrite），所以剩下能造成差异的，
 * 就是 shell / 编辑器 / 别的进程对这些文件的改动。
 *
 * 发现差异 → 本 World 转只读并报告差异；人在面板核对后可以确认并重建基线。
 * 基线本身带 HMAC：只改基线不改文件（或反过来）都会被发现。
 *
 * 不假装：同一账户能改文件的人通常也能读密钥；基线让改动可见，不是不可绕过的边界。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { readJsonFile, writeJsonFile } from './io.ts';
import {
  integrityError,
  isIntegrityMarker,
  type IntegrityMarker,
  type RecordIntegrity,
} from './integrity.ts';
import { isRecord, messageOf, sha256, stableJson } from './util.ts';

/** 基线条目；顺序固定，面板与测试都按它。 */
export const BASELINE_ITEMS = [
  'config',
  'settings',
  'pending',
  'overrides',
  'receipts',
  'guard',
  'isolation',
  'capabilities',
  'flowConsent',
  'trust',
  'proactive',
  'suppression',
  'audit',
  'packs',
] as const;
export type BaselineItem = (typeof BASELINE_ITEMS)[number]

/**
 * 旧版本写下的基线文件没有这些后加的条目：升级后首次启动时，若对应状态文件本来就不存在
 * （当前摘要为 missing），按一致处理并把 missing 补进内存 items；状态文件已存在却没有
 * 基线记录时仍报异常。条目写入磁盘后按普通条目比对。
 */
export const BASELINE_LATE_ITEMS: readonly BaselineItem[] = ['flowConsent'];

export const BASELINE_ITEM_TITLES: Readonly<Record<BaselineItem, string>> = {
  config: 'worlds 配置段',
  settings: '授权台账 settings.json',
  pending: '待确认队列 pending.json',
  overrides: '替换台账 overrides.json',
  receipts: '回执账本 receipts.json',
  guard: '防护计数 guard.json',
  isolation: '隔离级别 isolation.json',
  capabilities: '能力允许表 capabilities.json',
  flowConsent: '自动运行包代码的事前明示 flow-consent.json',
  trust: '作者公钥信任锚 reviewed-trust.json',
  proactive: '主动联系台账 proactive.json',
  suppression: '删除抑制表 suppression.json',
  audit: '导出审计 export-audit.json',
  packs: '已挂载包清单',
};

const BASELINE_ITEM_HINTS: Readonly<Record<BaselineItem, string>> = {
  config: '确认这次配置改动是你做的；若不是，先停用可疑 World，再在面板重建基线。',
  settings: '确认这次面板/授权改动是你做的；若不是，检查 settings.json 的来源后再重建基线。',
  pending: '确认队列改动是你处理的；若不是，拒绝可疑请求并检查 pending.json。',
  overrides: '替换台账只应由包管理写入；若不是你操作，先检查用户包再重建基线。',
  receipts: '回执可能由工具、人工核对或删除脱敏更新。若变更不在预期内，请检查回执、核对记录和运行日志。',
  guard: '防护计数只应由本 World 累加；计数被改过说明数据目录可能被别人写过。',
  isolation: '隔离级别只应由你在面板选择；不是你的选择就先停用包，再重建基线。',
  capabilities: '联网/模型能力允许只应由你在授权面板显式选择；不是你点的允许就先停用包，再重建基线。',
  flowConsent:
    '自动运行包代码的事前明示只应由你在授权面板确认或撤销；不是你做的就先检查 flow-consent.json，再重建基线。',
  trust: '作者公钥信任锚变了：先核对指纹，不是你的确认就不要重建基线。',
  proactive: '主动联系台账只应由调度器写入；不是你的操作就先检查待发意图。',
  suppression:
    '抑制表被删或被换成旧副本：已删除的正文可能借旧备份复活。先恢复原来的抑制表，再重建基线。',
  audit: '导出审计被删或被改：导出历史可能被人抹掉。先核对是谁导出过，再重建基线。',
  packs: '包目录被增删或当前包被换过；确认是你安装/升级的包后再重建基线。',
};

export interface BaselineDifference {
  readonly item: BaselineItem;
  readonly before: string;
  readonly after: string;
  readonly hint: string;
}

/**
 * 基线状态：
 * - unchecked：还没到 start 检查。
 * - ok：与记录一致（note 说明首次建立/重建）。
 * - anomaly：不一致，已转只读，等人工确认。
 */
export type BaselineSnapshot =
  | { readonly state: 'unchecked'; readonly reason: string }
  | {
      readonly state: 'ok';
      readonly checkedAt: string;
      readonly items: Readonly<Record<BaselineItem, string>>;
      readonly note?: string;
    }
  | {
      readonly state: 'anomaly';
      readonly checkedAt?: string;
      readonly reason: string;
      readonly differences: readonly BaselineDifference[];
    };

/** 基线文件：marker + 五项哈希 + 自己的签名。 */
export interface BaselineFile extends IntegrityMarker {
  createdAt: string;
  updatedAt: string;
  items: Record<BaselineItem, string>;
  mac: string;
}

interface StartupBaselineOptions {
  readonly path: string;
  readonly integrity: RecordIntegrity;
  /** 现场计算一项的哈希；必须确定性，且不写任何文件。 */
  readonly compute: (item: BaselineItem) => string;
  /** 写权守卫（只含旧世界启用位；基线异常本身不拦重建）。 */
  readonly canWrite: () => string | undefined;
  /**
   * 基线缺失时，检查数据目录里是否已有先前状态（返回一句描述，或 undefined）。
   * 有先前状态却没有基线 = 不是第一次启动，不能静默重建信任。
   */
  readonly priorState?: () => string | undefined;
  /** 时间来源；缺省系统时间。 */
  readonly now?: () => Date;
}

/** 短哈希：差异报告里只显示前 12 位，不刷屏也不暴露整份内容。 */
const short = (value: string): string =>
  value.length <= 16 ? value : `${value.slice(0, 12)}…`;

export class StartupBaseline {
  /** 基线文件路径。 */
  readonly path: string;
  private readonly integrity: RecordIntegrity;
  private readonly compute: (item: BaselineItem) => string;
  private readonly canWrite: () => string | undefined;
  private readonly priorState: (() => string | undefined) | undefined;
  private readonly now: () => Date;
  private pendingWrites: Set<BaselineItem> | undefined;
  private current: BaselineSnapshot = { state: 'unchecked', reason: '尚未检查启动基线' };

  constructor(options: StartupBaselineOptions) {
    this.path = options.path;
    this.integrity = options.integrity;
    this.compute = options.compute;
    this.canWrite = options.canWrite;
    this.priorState = options.priorState;
    this.now = options.now ?? (() => new Date());
  }

  snapshot(): BaselineSnapshot {
    return this.current;
  }

  /** 回读旧档也必须有可验证的基线。重读磁盘，不能只相信启动时留在内存里的快照。 */
  matchesVerifiedItem(item: BaselineItem): boolean {
    const expected = this.readValid()?.items[item];
    if (typeof expected !== 'string') return false;
    if (this.current.state === 'ok' && this.current.items[item] !== expected) return false;
    return this.safeCompute(item) === expected;
  }

  /** 差异存在时给写点的拒绝原因；没有差异时 undefined。 */
  blockReason(): string | undefined {
    const current = this.current;
    if (current.state !== 'anomaly') return undefined;
    const detail =
      current.differences.length === 0
        ? current.reason
        : `${current.reason}（${current.differences
            .map(
              (diff) =>
                `${BASELINE_ITEM_TITLES[diff.item]}：${short(diff.before)} → ${short(diff.after)}`,
            )
            .join('；')}）`;
    return `[WL-GUARD] 启动基线异常：${detail}。已转只读；人工操作建议：核对差异，确认是你自己的改动后在面板「安全」里重建基线。`;
  }

  /**
   * 启动时比对：
   * - 没有基线且没有任何先前状态 → 首次建立（信任当前状态，之后任何变化都要解释）。
   * - 没有基线但已有先前状态（签名过的台账 / 数据目录内容）→ 异常：
   *   基线被删或被藏起来了，不能静默重建信任，也不能把旧档重新签名。
   * - 基线读不懂/签名不符 → 异常（不猜哪一部分可信）。
   * - 任一项哈希变化 → 异常并列出差异。
   */
  check(): BaselineSnapshot {
    const now = this.now();
    const read = readJsonFile(this.path);
    if (!read.ok) {
      if (read.missing) {
        const prior = this.priorState?.();
        if (prior !== undefined) {
          this.current = {
            state: 'anomaly',
            reason: `启动基线缺失，但数据目录里已有先前状态（${prior}）：不自动重建信任。`,
            differences: [],
          };
          return this.current;
        }
        return this.establish('首次建立启动基线', now);
      }
      this.current = {
        state: 'anomaly',
        reason: `启动基线不可读：${read.reason}`,
        differences: [],
      };
      return this.current;
    }
    if (!isRecord(read.value) || !isIntegrityMarker(read.value) || !isRecord(read.value['items'])) {
      this.current = {
        state: 'anomaly',
        reason: integrityError('启动基线的形状不对', '核对文件来源后重建基线'),
        differences: [],
      };
      return this.current;
    }
    const file = read.value as unknown as BaselineFile;
    if (this.integrity.verify(read.value) !== 'ok') {
      this.current = {
        state: 'anomaly',
        checkedAt: now.toISOString(),
        reason: integrityError(
          '启动基线的签名不符（基线可能被同时改写）',
          '恢复备份；核对当前文件后重建基线',
        ),
        differences: [],
      };
      return this.current;
    }

    const differences: BaselineDifference[] = [];
    const items: Record<BaselineItem, string> = { ...file.items };
    for (const item of BASELINE_ITEMS) {
      const recorded = typeof file.items[item] === 'string' ? file.items[item] : undefined;
      const after = this.safeCompute(item);
      // 旧基线没有后加的条目：状态文件本来就不存在（missing）才算一致，并补进内存 items。
      if (recorded === undefined && BASELINE_LATE_ITEMS.includes(item) && after === 'missing') {
        items[item] = after;
        continue;
      }
      const before = recorded ?? '缺记录';
      if (before !== after) {
        differences.push({ item, before, after, hint: BASELINE_ITEM_HINTS[item] });
      }
    }
    if (differences.length > 0) {
      this.current = {
        state: 'anomaly',
        checkedAt: now.toISOString(),
        reason: `与上次记录的基线不一致：${differences
          .map((diff) => BASELINE_ITEM_TITLES[diff.item])
          .join('、')}`,
        differences,
      };
      return this.current;
    }
    this.current = {
      state: 'ok',
      checkedAt: now.toISOString(),
      items,
    };
    return this.current;
  }

  /**
   * 人工确认后重建基线：把当前状态记为新基线，清掉只读原因。
   * 只受旧世界启用位约束，不受基线异常本身约束（否则永远恢复不了）。
   */
  accept(): BaselineSnapshot {
    const blocked = this.canWrite();
    if (blocked !== undefined) throw new Error(`重建启动基线被拒：${blocked}`);
    const now = this.now();
    const previous = this.readValid();
    const items = this.computeAll();
    this.write(items, now, previous);
    this.current = {
      state: 'ok',
      checkedAt: now.toISOString(),
      items,
      note: '人工确认后已重建基线',
    };
    return this.current;
  }

  /**
   * 运行中复核磁盘上的基线文件：缺失、读不懂或签名不符都转异常并给出拒绝原因。
   * 与 check() 的区别是不做逐项比对、也绝不首次建立信任：文件没了就是没了。
   */
  verifyOnDisk(): string | undefined {
    const read = readJsonFile(this.path);
    const broken = !read.ok
      ? (read.missing ? '启动基线文件在运行中缺失' : `启动基线不可读：${read.reason}`)
      : (!isRecord(read.value) || !isIntegrityMarker(read.value) || !isRecord(read.value['items']))
        ? '启动基线的形状不对'
        : this.integrity.verify(read.value) !== 'ok'
          ? '启动基线的签名不符（基线可能被同时改写）'
          : undefined;
    if (broken === undefined) return undefined;
    this.current = { state: 'anomaly', reason: broken, differences: [] };
    return this.blockReason();
  }

  /** 同步事务里只收集实际写过的项目。回滚或抛错时丢弃，成功才一次性更新基线。 */
  recordOnSuccess<T extends { readonly ok: boolean }>(commit: () => T): T {
    const previous = this.pendingWrites;
    const writes = new Set<BaselineItem>();
    this.pendingWrites = writes;
    let result: T;
    try {
      result = commit();
    } finally {
      this.pendingWrites = previous;
    }
    if (result.ok) this.noteWrite([...writes]);
    return result;
  }

  /**
   * 本面板刚写完一项：把该项的新哈希记进基线。
   * 只在基线状态为 ok 时更新：异常期间不洗掉差异，先让人看见。
   * 不再看写权：调用方已经写成功了，若因旧世界刚被启用而不记，下次启动
   * 会把自己的写入误报成外部篡改。
   */
  noteWrite(items: readonly BaselineItem[], expectedConfig?: string): void {
    if (items.length === 0) return;
    if (this.pendingWrites !== undefined) {
      for (const item of items) this.pendingWrites.add(item);
      return;
    }
    if (this.current.state !== 'ok') return;
    const previous = this.readValid();
    if (previous === undefined) {
      this.current = {
        state: 'anomaly',
        reason: '启动基线在运行中缺失、不可读或签名不符',
        differences: [],
      };
      // 携带 expectedConfig 的写入（切包 / 卸载）必须能核对；核对不上就显式失败。
      // 普通 onWrite（回执、台账等已落盘）只标异常，不把失败抛回写入路径。
      if (expectedConfig !== undefined) {
        throw new Error('启动基线在运行中缺失、不可读或签名不符，本次配置写入无法核对；请在面板「安全」核对后重建基线');
      }
      return;
    }
    const next: Record<BaselineItem, string> = { ...previous.items };
    let changed = false;
    for (const item of items) {
      const value = this.safeCompute(item);
      // 仅认可切包前推导出的那一次写入，不能把宿主写入期间的并发编辑一起签入。
      if (item === 'config' && expectedConfig !== undefined && value !== expectedConfig) {
        this.check();
        throw new Error('配置写入期间出现其他改动，请核对启动基线');
      }
      if (next[item] !== value) {
        next[item] = value;
        changed = true;
      }
    }
    if (!changed) return;
    this.write(next, this.now(), previous);
    this.current = { ...this.current, items: next };
  }

  private safeCompute(item: BaselineItem): string {
    try {
      return this.compute(item);
    } catch (error) {
      return `compute-error:${messageOf(error)}`;
    }
  }

  private computeAll(): Record<BaselineItem, string> {
    const items = {} as Record<BaselineItem, string>;
    for (const item of BASELINE_ITEMS) items[item] = this.safeCompute(item);
    return items;
  }

  private establish(note: string, now: Date): BaselineSnapshot {
    const items = this.computeAll();
    // 算哈希期间写权可能已经交出去：落盘前再核一次，与 accept 同一规矩。
    const blocked = this.canWrite();
    if (blocked !== undefined) throw new Error(`建立启动基线被拒：${blocked}`);
    this.write(items, now, undefined);
    this.current = { state: 'ok', checkedAt: now.toISOString(), items, note };
    return this.current;
  }

  /** 读一份签名有效的基线；读不懂就 undefined（不拿坏文件当底稿）。 */
  private readValid(): BaselineFile | undefined {
    const read = readJsonFile(this.path);
    if (!read.ok || !isRecord(read.value)) return undefined;
    if (!isIntegrityMarker(read.value) || !isRecord(read.value['items'])) return undefined;
    if (this.integrity.verify(read.value) !== 'ok') return undefined;
    return read.value as unknown as BaselineFile;
  }

  private write(
    items: Record<BaselineItem, string>,
    now: Date,
    previous: BaselineFile | undefined,
  ): void {
    const body = {
      version: 1 as const,
      algorithm: 'hmac-sha256' as const,
      createdAt: previous?.createdAt ?? now.toISOString(),
      updatedAt: now.toISOString(),
      items,
    };
    writeJsonFile(this.path, this.integrity.sign(body));
  }
}

/* ── 现场哈希的小工具：World 只组合，不各写一套读法 ───────────────── */

/** 文件字节的哈希；缺失与读不了分开记，不把两者混成空串。 */
export function fileDigest(path: string): string {
  try {
    return `sha256:${sha256(readFileSync(path))}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    return code === 'ENOENT' ? 'missing' : `unreadable:${code}`;
  }
}

/** 从 JSON 文件里取一段再哈希；读不了时把原因记进哈希值。 */
export function jsonSectionDigest(path: string, pick: (value: unknown) => unknown): string {
  const read = readJsonFile(path);
  if (!read.ok) return read.missing ? 'missing' : `unreadable:${read.reason}`;
  try {
    return `sha256:${sha256(stableJson(pick(read.value)))}`;
  } catch (error) {
    return `unrepresentable:${messageOf(error)}`;
  }
}

/** 目录下的条目名（排序）；目录不存在或读不了时为空表。 */
export function directoryNames(path: string | undefined): string[] {
  if (path === undefined || path === '') return [];
  try {
    return readdirSync(path).sort();
  } catch {
    return [];
  }
}
