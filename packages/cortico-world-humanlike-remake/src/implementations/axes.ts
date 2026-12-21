/**
 * 八轴情绪规格与衰减算法：feeling（默认包）与 emotion（家族包）共用的中立层。
 *
 * 只放规格与纯函数；状态仍各存各的（feeling 一份总档案，emotion 按人、按群、按会话分档案），
 * 谁也不读写谁的档案。放在 implementations 根而不是某个家族包里：
 * 两个包各自单装都能用，不需要深层 import 另一个包的文件。
 *
 * 八轴取自普拉契克情绪轮；键名是稳定标识，改动属于状态格式变更。
 * 超过基线的部分按半衰期消退，基线以下的低落同样按半衰期回到底线。
 */
import { clamp, recordOf } from './shared.ts';

export interface AxisSpec {
  readonly key: string;
  readonly label: string;
  /** 平静时的基线。 */
  readonly base: number;
  /** 半衰期（分钟）：超过基线的部分多久减半。 */
  readonly halfLife: number;
  /** 偏高时她自己的状态，一句话（只说她自己的表达）。 */
  readonly up: string;
}

/**
 * 顺序即情绪轮顺序。半衰期取同一族引擎的量级：惊讶最快，信任最慢。
 * 两个包共用这一份，不各抄一张表。
 */
export const AXIS_SPECS = [
  { key: 'joy', label: '喜悦', base: 0.12, halfLife: 30, up: '松快，话变多，愿意接梗' },
  { key: 'trust', label: '信任', base: 0.15, halfLife: 720, up: '心里踏实，说话不设防' },
  { key: 'fear', label: '不安', base: 0.02, halfLife: 25, up: '怕说错、怕被丢下，往回缩' },
  { key: 'surprise', label: '惊讶', base: 0.02, halfLife: 6, up: '被惊到，还没回过神' },
  { key: 'sadness', label: '难过', base: 0.05, halfLife: 300, up: '沉，话少，不想解释' },
  { key: 'disgust', label: '厌恶', base: 0.03, halfLife: 150, up: '看不上，懒得理，不想接' },
  { key: 'anger', label: '愤怒', base: 0.03, halfLife: 12, up: '想顶回去，话短而硬' },
  { key: 'anticipation', label: '期待', base: 0.1, halfLife: 25, up: '等着，惦记，想去看一眼' },
] as const satisfies readonly AxisSpec[];

export type AxisKey = (typeof AXIS_SPECS)[number]['key'];

/** 由规格派生，不另手写一份键名表。 */
export const AXIS_KEYS: readonly AxisKey[] = AXIS_SPECS.map((axis) => axis.key);

/** 键放宽成 string：调用方拿到的参数本来就是未知字符串，先查表再收窄。 */
export const AXIS_BY_KEY: ReadonlyMap<string, AxisSpec> = new Map(
  AXIS_SPECS.map((axis) => [axis.key, axis] as const),
);

/** 已登记的规格：key 收窄成 AxisKey，索引轴表时不用再断言。 */
export interface KnownAxisSpec extends AxisSpec {
  readonly key: AxisKey;
}

/** 按字符串查轴；表就是唯一来源，命中时键一定是 AxisKey。 */
export function axisSpecOf(key: string): KnownAxisSpec | undefined {
  return AXIS_BY_KEY.get(key) as KnownAxisSpec | undefined;
}

/** 一条轴的最后一次拨动：值（0–1）与时刻（epoch ms）。 */
export interface AxisEntry {
  value: number;
  at: number;
}

/** 八轴的稀疏表：没拨过的轴不落盘，读时按基线。 */
export type AxisMap = Partial<Record<AxisKey, AxisEntry>>;

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** 清洗一条轴记录：字段齐全才保留，值夹到 0–1。 */
export function entryOf(value: unknown): AxisEntry | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const at = finite(record['at']);
  const level = finite(record['value']);
  if (at === undefined || level === undefined) return undefined;
  return { value: clamp(level, 0, 1), at };
}

/** 清洗一整张八轴表：只认规格里的轴，未知键丢弃。 */
export function axisMapOf(value: unknown): AxisMap {
  const map: AxisMap = {};
  const record = recordOf(value);
  if (record === undefined) return map;
  for (const axis of AXIS_SPECS) {
    const entry = entryOf(record[axis.key]);
    if (entry !== undefined) map[axis.key] = entry;
  }
  return map;
}

/** 按半衰期把一条轴衰减到 now：只有超过基线的部分会退。 */
export function decayedValue(
  axis: Pick<AxisSpec, 'base' | 'halfLife'>,
  entry: AxisEntry | undefined,
  nowMs: number,
): number {
  if (entry === undefined) return axis.base;
  const elapsedMinutes = Math.max(0, (nowMs - entry.at) / 60_000);
  const excess = entry.value - axis.base;
  if (excess === 0) return axis.base;
  const left = excess * 2 ** (-elapsedMinutes / axis.halfLife);
  return clamp(axis.base + left, 0, 1);
}

/** 全部八轴衰减到 now；键序与 AXIS_SPECS 一致。 */
export function snapshotAxes(axes: AxisMap, nowMs: number): Map<AxisKey, number> {
  return new Map(AXIS_SPECS.map((axis) => [axis.key, decayedValue(axis, axes[axis.key], nowMs)]));
}

/**
 * 值的档位：只说高低，不给数字。
 * 低档按「比基线高出多少」判，与 activeAxes 的 0.05 同一条线：
 * 没动过的轴（值就是基线）不给档位，动过一点的轴两边说法一致。
 */
export function band(value: number, base = 0): string {
  if (value - base < 0.05) return '';
  if (value >= 0.6) return '高';
  if (value >= 0.35) return '中';
  return '低';
}

export interface ActiveAxis {
  readonly key: AxisKey;
  readonly label: string;
  readonly value: number;
  readonly excess: number;
  readonly up: string;
}

/** 明显高于基线的轴，按超出量排序（同分按轴顺序，结果确定）。 */
export function activeAxes(values: ReadonlyMap<string, number>): ActiveAxis[] {
  return AXIS_SPECS.flatMap((axis) => {
    const value = values.get(axis.key) ?? axis.base;
    const excess = value - axis.base;
    return excess >= 0.05
      ? [{ key: axis.key, label: axis.label, value, excess, up: axis.up }]
      : [];
  }).sort((a, b) => b.excess - a.excess);
}
