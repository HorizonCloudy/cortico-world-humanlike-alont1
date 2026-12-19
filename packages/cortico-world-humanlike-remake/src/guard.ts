/**
 * [WL-GUARD] canary：工具回执与事件里出现这个标记就计数。
 *
 * 用途：量化「有人试图控制本 World」的次数，面板徽标显示累计次数。
 * 它只是观测，不拦任何东西；真正的拦截在写权、授权与完整性校验。
 *
 * 计数落 <dataDir>/humanlike-remake/guard.json，同样带 HMAC：
 * 抹掉计数也会被发现（签名不符时按 0 计并在面板报错，不静默）。
 */
import { readJsonFile, writeJsonFile } from './io.ts';
import { integrityError, type RecordIntegrity } from './integrity.ts';
import { isRecord, messageOf } from './util.ts';

/** canary 标记；提示词、拒绝文案与统计共用这一份。 */
export const GUARD_MARKER = '[WL-GUARD]';

/** 面板徽标与状态里的一份只读视图。 */
export interface GuardSnapshot {
  readonly count: number;
  readonly lastAt?: string;
  readonly lastSource?: string;
  readonly bySource: Readonly<Record<string, number>>;
  /** 计数文件读不了/签名不符/写不进去时的原因；不冒充「没有发生过」。 */
  readonly error?: string;
}

interface GuardFile {
  version: 1;
  count: number;
  bySource: Record<string, number>;
  lastAt?: string;
  lastSource?: string;
  mac?: string;
}

export interface GuardCanaryOptions {
  /** 记录完整性；生产传入。 */
  readonly integrity?: RecordIntegrity;
  /** 时间来源；缺省系统时间。 */
  readonly now?: () => Date;
  /** 写权守卫：返回原因时不落盘，只在内存计数并记下原因。 */
  readonly canWrite?: () => string | undefined;
  /** 成功落盘后的通知（基线把 guard.json 的新哈希记进去）。 */
  readonly onPersist?: () => void;
}

/** 一段文本里标记出现的次数（非重叠）。 */
export function countGuardMarkers(text: string): number {
  if (text === '') return 0;
  return text.split(GUARD_MARKER).length - 1;
}

export class GuardCanary {
  /** 计数文件路径；备份与诊断用。 */
  readonly path: string;
  private readonly integrity: RecordIntegrity | undefined;
  private readonly now: () => Date;
  private readonly canWrite: (() => string | undefined) | undefined;
  private readonly onPersist: (() => void) | undefined;
  private count = 0;
  private bySource: Record<string, number> = {};
  private lastAt: string | undefined;
  private lastSource: string | undefined;
  private error: string | undefined;
  private legacyUnsigned = false;

  constructor(path: string, options: GuardCanaryOptions = {}) {
    this.path = path;
    this.integrity = options.integrity;
    this.now = options.now ?? (() => new Date());
    this.canWrite = options.canWrite;
    this.onPersist = options.onPersist;
    this.load();
  }

  private load(): void {
    this.error = undefined;
    this.legacyUnsigned = false;
    const read = readJsonFile(this.path);
    if (!read.ok) {
      if (!read.missing) this.error = `防护计数不可读：${read.reason}`;
      return;
    }
    if (!isRecord(read.value)) {
      this.error = integrityError('防护计数的形状不对，按 0 计', '删除 guard.json 重新计数');
      return;
    }
    const file = read.value as unknown as GuardFile;
    if (this.integrity !== undefined) {
      const verdict = this.integrity.verify(read.value);
      if (verdict === 'invalid') {
        this.error = integrityError('防护计数被改过，按 0 计', '删除 guard.json 重新计数，并检查数据目录的写权限');
        return;
      }
      if (verdict === 'missing') this.legacyUnsigned = true;
    }
    this.count =
      typeof file.count === 'number' && Number.isSafeInteger(file.count) && file.count >= 0
        ? file.count
        : 0;
    this.bySource = {};
    if (isRecord(file.bySource)) {
      for (const [key, value] of Object.entries(file.bySource)) {
        if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
          this.bySource[key] = value;
        }
      }
    }
    if (typeof file.lastAt === 'string') this.lastAt = file.lastAt;
    if (typeof file.lastSource === 'string') this.lastSource = file.lastSource;
  }

  /** 记一段文本；返回这次数到的次数。写盘失败不抛错，只记在快照里。 */
  observe(text: string, source: string): number {
    const occurrences = countGuardMarkers(text);
    if (occurrences === 0) return 0;
    this.count += occurrences;
    this.bySource[source] = (this.bySource[source] ?? 0) + occurrences;
    this.lastAt = this.now().toISOString();
    this.lastSource = source;
    this.persist();
    return occurrences;
  }

  snapshot(): GuardSnapshot {
    return {
      count: this.count,
      bySource: { ...this.bySource },
      ...(this.lastAt === undefined ? {} : { lastAt: this.lastAt }),
      ...(this.lastSource === undefined ? {} : { lastSource: this.lastSource }),
      ...(this.error === undefined ? {} : { error: this.error }),
    };
  }

  /** 旧的无签名计数：一次性导入并签名；返回是否迁移了。 */
  sealLegacy(): boolean {
    if (this.integrity === undefined || !this.legacyUnsigned) return false;
    this.persist();
    return true;
  }

  private persist(): void {
    const blocked = this.canWrite?.();
    if (blocked !== undefined) {
      this.error = `防护计数未落盘：${blocked}`;
      return;
    }
    try {
      const body: GuardFile = {
        version: 1,
        count: this.count,
        bySource: { ...this.bySource },
        ...(this.lastAt === undefined ? {} : { lastAt: this.lastAt }),
        ...(this.lastSource === undefined ? {} : { lastSource: this.lastSource }),
      };
      writeJsonFile(
        this.path,
        this.integrity === undefined ? body : this.integrity.sign(body as unknown as Record<string, unknown>),
      );
      this.error = undefined;
      this.legacyUnsigned = false;
      this.onPersist?.();
    } catch (error) {
      this.error = `防护计数未落盘：${messageOf(error)}`;
    }
  }
}
