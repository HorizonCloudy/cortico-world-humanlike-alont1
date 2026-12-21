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
  AXIS_BY_KEY,
  AXIS_SPECS,
  activeAxes,
  axisMapOf,
  axisSpecOf,
  band,
  decayedValue,
  snapshotAxes,
  type AxisKey,
  type AxisMap,
} from './axes.ts';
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

interface FeelingNote {
  at: string;
  axis: AxisKey;
  why: string;
}

interface FeelingData {
  version: 1;
  axes: AxisMap;
  notes: FeelingNote[];
}

const emptyData = (): FeelingData => ({ version: STATE_VERSION, axes: {}, notes: [] });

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
  const axes = axisMapOf(record['axes']);
  const notes = Array.isArray(record['notes'])
    ? record['notes'].flatMap((item) => noteOf(item) ?? []).slice(0, NOTE_CAP)
    : [];
  return { version: STATE_VERSION, axes, notes };
}

export const FEELING_NOW: RegisteredImplementation = {
  id: 'builtin.feeling_now',
  description:
    '看她此刻的八轴情绪（哪几条明显、各是什么感觉）。只读她自己的状态，不替别人判断感受，不报数值。',
  permissions: permissionsOf('builtin.feeling_now'),
  async run(_args, ctx): Promise<ImplementationResult> {
    const data = load(ctx);
    const values = snapshotAxes(data.axes, nowOf(ctx.now).getTime());
    const active = activeAxes(values);
    const dominant = active[0];
    const latest = data.notes[0];
    return {
      text: [
        active.length === 0
          ? '此刻情绪：平稳，没有哪条明显起来。'
          : `此刻情绪：${active
              .slice(0, 4)
              .map(({ label, value, excess }) => `${label}${band(value, value - excess)}`)
              .join('、')}。`,
        dominant === undefined ? '' : `最明显的是${dominant.label}：${dominant.up}。`,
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
    const axis = axisSpecOf(axisKey);
    if (axis === undefined) {
      throw new ImplementationArgError(`axis 只能是 ${AXIS_SPECS.map((item) => item.key).join('、')}`);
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
    const current = decayedValue(axis, data.axes[axis.key], nowMs);
    const next = clamp(current + delta, 0, 1);
    data.axes[axis.key] = { value: next, at: nowMs };
    if (why !== '') {
      data.notes = [{ at: now.toISOString(), axis: axis.key, why }, ...data.notes].slice(0, NOTE_CAP);
    }
    saveState(ctx, STATE_NAME, data);
    const level = band(next, axis.base);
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
