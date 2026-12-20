/**
 * 口风档案的形状、读写、保留期、容量与删除。
 *
 * 数据只写本模块命名空间
 * （<dataDir>/humanlike-remake/state/humanlike-humanizer/humanizer/profile.json）。
 * - 采样只来自自己发出的回复（由壳在维护时过滤），他人的来信从不进入统计；
 * - 档案按「谈话 × 模型家族」分键，键里的两段用 \u0000 分隔，不会互相串；
 * - 坏档 fail-closed：整档不可用时只给原因，不当成空档静默清掉；
 *   个别条目认不出时原样保留（unreadable），写回时一起写回，并在读档结果里报告条数；
 * - 保留期与删除在这里落地，读路径只过滤、不返回超期内容。
 */
import type { ImplementationState } from '../../state.ts';
import { compareCodePoints, type ScopeAxes, type ScopeDescriptor } from 'humanlike-playbook-schema';
import { isRecord, singleLine } from '../../util.ts';
import { DAY_MS, NO_MODULE_STATE_MESSAGE, clampRetentionDays } from '../shared.ts';
import { parsedScopeAxes } from '../scope-bridge.ts';
import { legacyEntryScopeOf } from '../scope-bridge.ts';
import { TELL_KEYS, type TellKey } from './tells.ts';

export const HUMANIZER_STATE_NAME = 'profile';
export const HUMANIZER_STATE_VERSION = 1;

/** 保留期与它的可配置范围（面板与实现共用同一对上下限）。 */
export const HUMANIZER_RETENTION_DAYS = 180;
export const HUMANIZER_RETENTION_MIN = 7;
export const HUMANIZER_RETENTION_MAX = 3650;

/** 最少样本数与它的可配置范围。 */
export const HUMANIZER_MIN_SAMPLES = 2;
export const HUMANIZER_MIN_SAMPLES_MIN = 1;
export const HUMANIZER_MIN_SAMPLES_MAX = 20;

/** 一行最多列几条与它的可配置范围。 */
export const HUMANIZER_MAX_TELLS = 3;
export const HUMANIZER_MAX_TELLS_MIN = 1;
export const HUMANIZER_MAX_TELLS_MAX = 6;

/** 一行提示的预算范围。 */
export const HUMANIZER_MIN_BUDGET = 40;
export const HUMANIZER_MAX_BUDGET = 240;
export const HUMANIZER_DEFAULT_BUDGET = 120;

/** 档案条数上限：超出按最后更新时间淘汰最老的（不是用户删除，不记墓碑）。 */
export const HUMANIZER_PROFILE_CAP = 64;
/** 每个档案最多记几个完整模型名。 */
export const HUMANIZER_MODEL_NAMES = 8;
/** 谈话键的读取上限：只防病态长串，正常键远小于它；超限条目按认不出保留，不截断。 */
export const HUMANIZER_CONVERSATION_MAX = 4096;
/** 单类计数上限：防止长期累积溢出成无意义的巨大数字。 */
export const TELL_COUNT_CAP = 1_000_000;

export interface HumanizerProfile {
  /** 谈话键（由目标会话或入站发送者键派生）。 */
  readonly conversation: string;
  /** 数据作用域的轴；旧档没有时按谈话键映射（认不出只留 session）。 */
  readonly scope?: ScopeAxes;
  readonly family: string;
  readonly label: string;
  /** 见过的完整模型名，最多 HUMANIZER_MODEL_NAMES 个，新的在前。 */
  readonly modelNames: readonly string[];
  readonly samples: number;
  readonly chars: number;
  /** 16 类各自的累计命中次数。 */
  readonly tells: Readonly<Partial<Record<TellKey, number>>>;
  /** 16 类各自的 0~1 EMA 权重。 */
  readonly weights: Readonly<Partial<Record<TellKey, number>>>;
  /** 最后更新时间（毫秒）。 */
  readonly at: number;
}

/** 累积型档案：内部可变（维护时原地更新），对外仍以整档读写。 */
export interface HumanizerData {
  version: number;
  /** 已统计到的事件游标：下次只读更新的。 */
  lastCursor: number;
  /** 键是 `${谈话键}\u0000${家族}`；值只含自己的回复统计。 */
  profiles: Record<string, HumanizerProfile>;
  /**
   * 读档时认不出的原始条目（键 → 原值）：不参与统计，但写回时原样保留，
   * 不因为一次读写就把用户的数据清洗掉。面板显示条数。
   */
  unreadable: Record<string, unknown>;
}

export function emptyHumanizerData(): HumanizerData {
  return { version: HUMANIZER_STATE_VERSION, lastCursor: 0, profiles: {}, unreadable: {} };
}

/** 档案键：谈话与家族两段都以 \u0000 分隔，键里不会互相串。 */
export function profileKeyOf(conversation: string, family: string): string {
  return `${conversation}\u0000${family}`;
}

/** 一条档案自己的范围：新档 scope 优先，旧档按谈话键映射（不猜前缀）。 */
export function profileDataScopeOf(
  profile: Pick<HumanizerProfile, 'conversation' | 'scope'>,
  pack: string,
): ScopeDescriptor {
  if (profile.scope !== undefined) {
    return { pack, ...profile.scope };
  }
  return legacyEntryScopeOf(pack, { channel: profile.conversation });
}

/** 读档结果：整档坏只给原因；个别条目认不出给条数（原值已保留）。 */
export interface HumanizerArchive {
  readonly data: HumanizerData;
  readonly discarded?: string;
  readonly dropped?: number;
}

const shortOf = (value: unknown, max: number): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const text = singleLine(value);
  return text === '' ? undefined : text.slice(0, max);
};

/** 键字段：原样保留，不压空白、不截断；超长只当作认不出（原值保留）。 */
const keyOf = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value !== '' && value.length <= max ? value : undefined;

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** 16 类键表上的数值记录：计数与权重只差归一化函数，不各写一遍循环。 */
function tellRecordOf(
  value: unknown,
  normalize: (amount: number) => number | undefined,
): Partial<Record<TellKey, number>> {
  const record = isRecord(value) ? value : {};
  const out: Partial<Record<TellKey, number>> = {};
  for (const key of TELL_KEYS) {
    const amount = finite(record[key]);
    if (amount === undefined) continue;
    const normalized = normalize(amount);
    if (normalized === undefined) continue;
    out[key] = normalized;
  }
  return out;
}

const countsOf = (value: unknown): Partial<Record<TellKey, number>> =>
  tellRecordOf(value, (amount) =>
    amount > 0 ? Math.min(TELL_COUNT_CAP, Math.floor(amount)) : undefined,
  );

const round2 = (value: number): number => Math.round(value * 100) / 100;

const weightsOf = (value: unknown): Partial<Record<TellKey, number>> =>
  tellRecordOf(value, (weight) => Math.max(0, Math.min(1, round2(weight))));

/** 解析一条档案；字段不合法时返回 undefined（调用方按认不出保留原值）。 */
function parseProfile(key: string, value: unknown): HumanizerProfile | undefined {
  if (!isRecord(value)) return undefined;
  const conversation = keyOf(value['conversation'], HUMANIZER_CONVERSATION_MAX);
  const family = keyOf(value['family'], 64);
  const at = finite(value['at']);
  if (conversation === undefined || family === undefined || at === undefined) return undefined;
  if (key !== profileKeyOf(conversation, family)) return undefined;
  const modelNames = Array.isArray(value['modelNames'])
    ? value['modelNames']
        .map((item) => shortOf(item, 120))
        .filter((item): item is string => item !== undefined)
        .slice(0, HUMANIZER_MODEL_NAMES)
    : [];
  return {
    conversation,
    ...(parsedScopeAxes(value['scope']) === undefined
      ? {}
      : { scope: parsedScopeAxes(value['scope']) }),
    family,
    label: shortOf(value['label'], 64) ?? family,
    modelNames,
    samples: Math.max(0, Math.floor(finite(value['samples']) ?? 0)),
    chars: Math.max(0, Math.floor(finite(value['chars']) ?? 0)),
    tells: countsOf(value['tells']),
    weights: weightsOf(value['weights']),
    at,
  };
}

/** 读档：好的条目进 profiles，认不出的进 unreadable；版本不符整档丢弃并给原因。 */
export function readHumanizerArchive(value: unknown): HumanizerArchive {
  if (value === undefined) return { data: emptyHumanizerData() };
  if (!isRecord(value)) return { data: emptyHumanizerData(), discarded: '档案不是对象，无法识别' };
  if (value['version'] !== HUMANIZER_STATE_VERSION) {
    return {
      data: emptyHumanizerData(),
      discarded: `档案版本 ${String(value['version'])} 与当前版本 ${HUMANIZER_STATE_VERSION} 不符`,
    };
  }
  const profiles: Record<string, HumanizerProfile> = {};
  const unreadable: Record<string, unknown> = {};
  const rawProfiles = isRecord(value['profiles']) ? value['profiles'] : {};
  for (const key of Object.keys(rawProfiles)) {
    const profile = parseProfile(key, rawProfiles[key]);
    if (profile === undefined) unreadable[key] = rawProfiles[key];
    else profiles[key] = profile;
  }
  // 容量上限与写路径共用一份：读档也不把超限的旧档带进内存。
  trimProfiles(profiles);
  const lastCursor = finite(value['lastCursor']);
  const dropped = Object.keys(unreadable).length;
  return {
    data: {
      version: HUMANIZER_STATE_VERSION,
      lastCursor: lastCursor === undefined ? 0 : Math.max(0, Math.floor(lastCursor)),
      profiles,
      unreadable,
    },
    ...(dropped === 0 ? {} : { dropped }),
  };
}

/** 读本模块的状态档；坏档（JSON 坏了、形状不对）都折成原因，不抛出。 */
export function loadHumanizerArchive(
  state: Pick<ImplementationState, 'read'> | undefined,
): HumanizerArchive {
  if (state === undefined) return { data: emptyHumanizerData(), discarded: NO_MODULE_STATE_MESSAGE };
  try {
    return readHumanizerArchive(state.read(HUMANIZER_STATE_NAME));
  } catch (error) {
    return {
      data: emptyHumanizerData(),
      discarded: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 落盘形状：认不出的条目原样写回，好的档案优先。 */
export function serializableHumanizerData(data: HumanizerData): Record<string, unknown> {
  return {
    version: data.version,
    lastCursor: data.lastCursor,
    profiles: { ...data.unreadable, ...data.profiles },
  };
}

/** 写档：整档原子替换（ModuleStateStore 负责原子写与写权守卫）。 */
export function saveHumanizerArchive(state: ImplementationState, data: HumanizerData): void {
  state.write(HUMANIZER_STATE_NAME, serializableHumanizerData(data));
}

/* ── 保留期、容量与删除 ───────────────────────────────────────── */

export function retentionDaysOf(value: unknown): number {
  return clampRetentionDays(value, HUMANIZER_RETENTION_DAYS);
}

/** 保留期窗口下界：早于它的档案不可见、也不可检索。 */
export function cutoffOf(now: number, retentionDays: number): number {
  return now - retentionDays * DAY_MS;
}

/** 档案在保留期内（读路径用它过滤，不返回超期内容）。 */
export function profileFresh(profile: HumanizerProfile, now: number, retentionDays: number): boolean {
  return profile.at >= cutoffOf(now, retentionDays);
}

/** 超过条数上限时淘汰最老的（按 at，再按键，结果确定）。 */
export function trimProfiles(profiles: Record<string, HumanizerProfile>): number {
  const keys = Object.keys(profiles);
  const over = keys.length - HUMANIZER_PROFILE_CAP;
  if (over <= 0) return 0;
  const doomed = keys
    .sort((a, b) => profiles[a]!.at - profiles[b]!.at || compareCodePoints(a, b))
    .slice(0, over);
  for (const key of doomed) delete profiles[key];
  return over;
}

/** 删除满足条件的档案；返回删除条数。按谈话、按家族、按保留期共用这一份。 */
function deleteWhere(data: HumanizerData, matches: (profile: HumanizerProfile) => boolean): number {
  let removed = 0;
  for (const [key, profile] of Object.entries(data.profiles)) {
    if (!matches(profile)) continue;
    delete data.profiles[key];
    removed += 1;
  }
  return removed;
}

/** 清理超期档案；返回清理条数。原地更新，调用方负责在有变化时落盘。 */
export function sweepRetention(data: HumanizerData, now: number, retentionDays: number): number {
  const cutoff = cutoffOf(now, retentionDays);
  return deleteWhere(data, (profile) => profile.at < cutoff);
}

/** 按谈话删除；返回删除条数。 */
export function deleteConversation(data: HumanizerData, conversation: string): number {
  return deleteWhere(data, (profile) => profile.conversation === conversation);
}

/** 按模型家族删除；返回删除条数。 */
export function deleteFamily(data: HumanizerData, family: string): number {
  return deleteWhere(data, (profile) => profile.family === family);
}

/** 全删（含认不出的条目：用户明确要求清空）；返回删除的总条数。 */
export function deleteAllProfiles(data: HumanizerData): number {
  const removed = Object.keys(data.profiles).length + Object.keys(data.unreadable).length;
  data.profiles = {};
  data.unreadable = {};
  return removed;
}
