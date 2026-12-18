/**
 * 内在情绪（feeling）预审实现：八条会自己淡下去的情绪轴。
 *
 * 从旧 src/modules/feeling（上游 cortico-world-feeling，MIT）移植的核心语义，
 * 不 import 根 src，也不带任何联动：
 * - 八条轴取自普拉契克情绪轮，各有基线与半衰期，超过基线的那部分按半衰期消退；
 * - 情绪只描述她自己此刻的状态，只调节她自己的表达；
 * - 回执说人话（哪条明显、什么感觉），不报小数或百分比。
 *
 * 本票收紧的部分：
 * - 不替他人判断感受：回执与提示词都只说「你自己的语气」，不产出「他很难过」这类结论；
 * - 闲置唤醒是单独的主动联系工具（proactive.contact，B 级）：默认没有授权；
 *   它只登记意图，发送仍由壳的调度器按静默时段、间隔与额度决定。
 *
 * 精简掉的部分：PAD 投影、复合情绪表、反刍、提醒推送、与 pulse/affinity/life 的桥接。
 */
import { createHash } from 'node:crypto';
import type { ImplementationContext, ImplementationResult, RegisteredImplementation } from '../registry.ts';
import { parseProactiveDeclaration } from '../proactive/declaration.ts';
import {
  ImplementationArgError,
  argText,
  clamp,
  clampText,
  loadState,
  nowOf,
  permissionsOf,
  recordOf,
  registerProactive,
  saveState,
  stringField,
} from './shared.ts';

const STATE_NAME = 'feeling';
const STATE_VERSION = 1;
const NOTE_CAP = 20;
/** 闲置阈值：最近一封来信不足这么久，就不算闲置，不允许登记唤醒。 */
const IDLE_MIN_MS = 30 * 60_000;

const AXIS_KEYS = ['joy', 'trust', 'fear', 'surprise', 'sadness', 'disgust', 'anger', 'anticipation'] as const;
type AxisKey = (typeof AXIS_KEYS)[number];

interface AxisSpec {
  readonly key: AxisKey;
  readonly label: string;
  /** 平静时的基线。 */
  readonly base: number;
  /** 半衰期（分钟）：超过基线的那部分多久减半。 */
  readonly halfLife: number;
  /** 偏高时她自己的状态，一句话。 */
  readonly up: string;
}

/** 顺序即情绪轮顺序；键名是稳定标识，改动属于状态格式变更。 */
const AXES: readonly AxisSpec[] = [
  { key: 'joy', label: '喜悦', base: 0.12, halfLife: 30, up: '松快，话变多，愿意接梗' },
  { key: 'trust', label: '信任', base: 0.15, halfLife: 720, up: '心里踏实，说话不设防' },
  { key: 'fear', label: '不安', base: 0.02, halfLife: 25, up: '怕说错、怕被丢下，往回缩' },
  { key: 'surprise', label: '惊讶', base: 0.02, halfLife: 6, up: '被惊到，还没回过神' },
  { key: 'sadness', label: '难过', base: 0.05, halfLife: 300, up: '沉，话少，不想解释' },
  { key: 'disgust', label: '厌恶', base: 0.03, halfLife: 150, up: '看不上，懒得理，不想接' },
  { key: 'anger', label: '愤怒', base: 0.03, halfLife: 12, up: '想顶回去，话短而硬' },
  { key: 'anticipation', label: '期待', base: 0.10, halfLife: 25, up: '等着，惦记，想去看一眼' },
];

const AXIS_BY_KEY: ReadonlyMap<string, AxisSpec> = new Map(AXES.map((axis) => [axis.key, axis]));

interface AxisEntry {
  /** 最后一次拨动后的值（0–1）。 */
  value: number;
  /** 最后一次拨动的时刻（epoch ms）。 */
  at: number;
}

interface FeelingNote {
  at: string;
  axis: AxisKey;
  why: string;
}

interface FeelingData {
  version: 1;
  axes: Partial<Record<AxisKey, AxisEntry>>;
  notes: FeelingNote[];
}

const emptyData = (): FeelingData => ({ version: STATE_VERSION, axes: {}, notes: [] });

function entryOf(value: unknown): AxisEntry | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const at = record['at'];
  const level = record['value'];
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined;
  if (typeof level !== 'number' || !Number.isFinite(level)) return undefined;
  return { value: clamp(level, 0, 1), at };
}

function noteOf(value: unknown): FeelingNote | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const at = stringField(record, 'at');
  const axis = stringField(record, 'axis');
  if (at === undefined || axis === undefined || !AXIS_BY_KEY.has(axis)) return undefined;
  return { at, axis: axis as AxisKey, why: stringField(record, 'why') ?? '' };
}

function load(ctx: ImplementationContext): FeelingData {
  const record = loadState(ctx, STATE_NAME, STATE_VERSION);
  if (record === undefined) return emptyData();
  const rawAxes = recordOf(record['axes']) ?? {};
  const axes: Partial<Record<AxisKey, AxisEntry>> = {};
  for (const axis of AXES) {
    const entry = entryOf(rawAxes[axis.key]);
    if (entry !== undefined) axes[axis.key] = entry;
  }
  const notes = Array.isArray(record['notes'])
    ? record['notes'].flatMap((item) => noteOf(item) ?? []).slice(0, NOTE_CAP)
    : [];
  return { version: STATE_VERSION, axes, notes };
}

/** 按半衰期把一条轴衰减到 now：只有超过基线的部分会退。 */
function decayed(axis: AxisSpec, entry: AxisEntry | undefined, nowMs: number): number {
  if (entry === undefined) return axis.base;
  const elapsedMinutes = Math.max(0, (nowMs - entry.at) / 60_000);
  const excess = entry.value - axis.base;
  if (excess === 0) return axis.base;
  const left = excess * 2 ** (-elapsedMinutes / axis.halfLife);
  return clamp(axis.base + left, 0, 1);
}

/** 全部轴衰减到 now；返回 key → 值。 */
function snapshot(data: FeelingData, nowMs: number): Map<string, number> {
  return new Map(AXES.map((axis) => [axis.key, decayed(axis, data.axes[axis.key], nowMs)]));
}

/** 值的档位：只说高低，不给数字。 */
function band(value: number): string {
  if (value >= 0.6) return '高';
  if (value >= 0.35) return '中';
  if (value >= 0.15) return '低';
  return '';
}

/** 明显高于基线的轴，按超出量排序。 */
function activeAxes(values: ReadonlyMap<string, number>): Array<{ axis: AxisSpec; value: number; excess: number }> {
  return AXES.flatMap((axis) => {
    const value = values.get(axis.key) ?? axis.base;
    const excess = value - axis.base;
    return excess >= 0.05 ? [{ axis, value, excess }] : [];
  }).sort((a, b) => b.excess - a.excess);
}

export const FEELING_NOW: RegisteredImplementation = {
  id: 'builtin.feeling_now',
  description:
    '看她此刻的八轴情绪（哪几条明显、各是什么感觉）。只读她自己的状态，不替别人判断感受，不报数值。',
  permissions: permissionsOf('builtin.feeling_now'),
  async run(_args, ctx): Promise<ImplementationResult> {
    const data = load(ctx);
    const values = snapshot(data, nowOf(ctx.now).getTime());
    const active = activeAxes(values);
    const dominant = active[0];
    const latest = data.notes[0];
    return {
      text: [
        active.length === 0
          ? '此刻情绪：平稳，没有哪条明显起来。'
          : `此刻情绪：${active
              .slice(0, 4)
              .map(({ axis, value }) => `${axis.label}${band(value)}`)
              .join('、')}。`,
        dominant === undefined ? '' : `最明显的是${dominant.axis.label}：${dominant.axis.up}。`,
        latest === undefined
          ? ''
          : `最近一次拨动：${AXIS_BY_KEY.get(latest.axis)?.label ?? latest.axis}${latest.why === '' ? '' : `（因为：${latest.why}）`}。`,
        '这些只描述你自己的状态、只调节你自己的表达；不替别人判断感受，也会自己慢慢淡下去。',
      ]
        .filter((line) => line !== '')
        .join('\n'),
    };
  },
};

export const FEELING_FEEL: RegisteredImplementation = {
  id: 'builtin.feeling_feel',
  description:
    '拨一下自己的八轴情绪之一（delta 正数加、负数减，可写一句为什么）。只改她自己的状态，不评价别人。',
  permissions: permissionsOf('builtin.feeling_feel'),
  async run(args, ctx): Promise<ImplementationResult> {
    const axisKey = argText(args['axis']);
    const axis = AXIS_BY_KEY.get(axisKey);
    if (axis === undefined) {
      throw new ImplementationArgError(`axis 只能是 ${AXES.map((item) => item.key).join('、')}`);
    }
    const rawDelta = args['delta'];
    if (rawDelta !== undefined && (typeof rawDelta !== 'number' || !Number.isFinite(rawDelta) || Math.abs(rawDelta) > 1)) {
      throw new ImplementationArgError('delta 必须是 -1 到 1 之间的数字');
    }
    const delta = typeof rawDelta === 'number' ? rawDelta : 0.2;
    const why = clampText(typeof args['why'] === 'string' ? args['why'] : '', 60);

    const now = nowOf(ctx.now);
    const nowMs = now.getTime();
    const data = load(ctx);
    const current = decayed(axis, data.axes[axis.key], nowMs);
    const next = clamp(current + delta, 0, 1);
    data.axes[axis.key] = { value: next, at: nowMs };
    if (why !== '') {
      data.notes = [{ at: now.toISOString(), axis: axis.key, why }, ...data.notes].slice(0, NOTE_CAP);
    }
    saveState(ctx, STATE_NAME, data);
    const level = band(next);
    return {
      text:
        `拨了一下${axis.label}，现在是${level === '' ? '平稳' : level}` +
        `${why === '' ? '' : `（因为：${why}）`}。这只影响你自己的语气与篇幅，不给别人定性。`,
    };
  },
};

/** 稳定的事件键：同一句唤醒内容只登记一次，不靠时间戳绕过去重。 */
function wakeKeyOf(content: string): string {
  return `feeling-wake:${createHash('sha256').update(content).digest('hex').slice(0, 16)}`;
}

export const FEELING_WAKE: RegisteredImplementation = {
  id: 'builtin.feeling_wake',
  description:
    '闲置唤醒：在长时间没人说话时登记一次主动联系的意图（内容、理由、可选最早时间）。默认关闭，需要单独授权；只登记，不发送。最近还有来信时拒绝登记。',
  permissions: permissionsOf('builtin.feeling_wake'),
  async run(args, ctx): Promise<ImplementationResult> {
    // 先压成一行再算事件键与登记内容：同一句话永远得到同一个键，不靠时间戳绕过去重。
    const content = typeof args['content'] === 'string' ? args['content'].trim() : '';
    if (content === '') throw new ImplementationArgError('content 不能为空——想说什么');

    // 闲置是登记的前提：最近还有来信（或无法确定最近活跃时间）时不打扰。
    const last = ctx.lastActivityAt;
    if (last === undefined) {
      return {
        text: '不登记：无法确定最近一次来信时间，宁可不动，也不在可能正聊着时插话。',
        failed: true,
      };
    }
    const idleMs = nowOf(ctx.now).getTime() - last.getTime();
    if (idleMs < IDLE_MIN_MS) {
      const minutes = Math.max(0, Math.round(idleMs / 60_000));
      return {
        text: `不登记：最近还有来信（约 ${minutes} 分钟前），不算闲置。等真的安静下来再说。`,
        failed: true,
      };
    }

    const declaration = parseProactiveDeclaration({
      eventKey: wakeKeyOf(content),
      content,
      reason: args['reason'],
      ...(args['notBefore'] === undefined ? {} : { notBefore: args['notBefore'] }),
    });
    if (!declaration.ok) throw new ImplementationArgError(declaration.reason);
    // 登记收口与 builtin.proactive_intent 共用一份。
    return registerProactive(ctx, declaration.value);
  },
};
