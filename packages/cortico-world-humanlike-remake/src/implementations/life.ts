/**
 * 作息（life）预审实现：她此刻的状态，以及它如何影响话量。
 *
 * 从旧 src/modules/life 移植的核心语义（不 import 根 src）：
 * - 状态是时间驱动的：没有存档时按本地时刻给一个默认精力；
 * - 精力决定话量，心情决定语气；
 * - 状态落盘，重启后还在，卸载包不删档。
 *
 * 精简掉的部分：随机活动链、主动搭话、跨模块聚合、好感度联动。
 * 主动联系的登记入口在工具 binding 上（builtin.proactive_intent），由壳的调度器统一发送；
 * 本实现只管作息状态本身。
 */
import type {
  ImplementationContext,
  ImplementationResult,
  RegisteredImplementation,
} from '../registry.ts';
import {
  ImplementationArgError,
  clamp,
  loadState,
  localHour,
  nowOf,
  permissionsOf,
  round1,
  saveState,
  stringField,
  timezoneOf,
} from './shared.ts';

const STATE_NAME = 'life';
const STATE_VERSION = 1;

interface LifeData {
  version: 1;
  activity: string;
  mood: string;
  /** 0–1 */
  energy: number;
}

/** 没有存档时按本地时刻估一个精力：后半夜低，白天高。 */
function energyAt(hour: number): number {
  if (hour >= 9 && hour < 18) return 0.8;
  if (hour >= 18 && hour < 22.5) return 0.7;
  if (hour >= 22.5 || hour < 1) return 0.55;
  if (hour < 3.5) return 0.35;
  if (hour < 6) return 0.3;
  return 0.6;
}

function defaultData(ctx: ImplementationContext): LifeData {
  const now = nowOf(ctx.now);
  return {
    version: STATE_VERSION,
    activity: '清醒着',
    mood: '平静',
    energy: round1(energyAt(localHour(now, timezoneOf(ctx.timezone))) * 100) / 100,
  };
}

function load(ctx: ImplementationContext): LifeData {
  const record = loadState(ctx, STATE_NAME, STATE_VERSION);
  if (record === undefined) return defaultData(ctx);
  const energy = record['energy'];
  return {
    version: STATE_VERSION,
    activity: stringField(record, 'activity') ?? '清醒着',
    mood: stringField(record, 'mood') ?? '平静',
    energy: typeof energy === 'number' ? clamp(energy, 0, 1) : 0.6,
  };
}

/** 精力 → 话量建议：只说该怎么调整篇幅，不替模型决定内容。 */
function volumeHint(energy: number): string {
  if (energy >= 0.7) return '正常接话，可以多聊两句，也可以接梗。';
  if (energy >= 0.4) return '话少一点：一句能说完就别展开，别硬写长段。';
  return '只回最短的：能不追问就不追问，能几个字说完就几个字。';
}

function energyLabel(energy: number): string {
  if (energy >= 0.7) return '精神不错';
  if (energy >= 0.4) return '有点松散';
  return '犯困没电';
}

export const LIFE_NOW: RegisteredImplementation = {
  id: 'builtin.life_now',
  description: '看她此刻的作息状态（在做什么、心情、精力）和它对应的话量建议。只读本地状态。',
  permissions: permissionsOf('builtin.life_now'),
  async run(_args, ctx): Promise<ImplementationResult> {
    const data = load(ctx);
    return {
      text: [
        `此刻：${data.activity}；心情：${data.mood}；精力：${energyLabel(data.energy)}。`,
        `话量：${volumeHint(data.energy)}`,
        '这只是当下的状态，不是拒绝人的理由：对方真有急事或需要帮忙时，说清状态再尽力帮。',
      ].join('\n'),
    };
  },
};

export const LIFE_UPDATE: RegisteredImplementation = {
  id: 'builtin.life_update',
  description: '更新她此刻的作息状态（在做什么、心情、精力 0–1）。写成功才回「改好了」。',
  permissions: permissionsOf('builtin.life_update'),
  async run(args, ctx): Promise<ImplementationResult> {
    const activity = typeof args['activity'] === 'string' ? args['activity'].trim() : '';
    const mood = typeof args['mood'] === 'string' ? args['mood'].trim() : '';
    const energy = args['energy'];
    if (energy !== undefined && (typeof energy !== 'number' || !Number.isFinite(energy))) {
      throw new ImplementationArgError('energy 必须是 0–1 的数字');
    }
    if (activity === '' && mood === '' && energy === undefined) {
      throw new ImplementationArgError('activity、mood、energy 至少给一个');
    }

    const data = load(ctx);
    if (activity !== '') data.activity = activity.slice(0, 30);
    if (mood !== '') data.mood = mood.slice(0, 12);
    if (typeof energy === 'number') data.energy = round1(clamp(energy, 0, 1) * 100) / 100;

    // 先写盘，再回成功文案：写不进去时不会听到「改好了」。
    saveState(ctx, STATE_NAME, data);
    return {
      text: `改好了：${data.activity}；心情 ${data.mood}；精力 ${energyLabel(data.energy)}。话量：${volumeHint(data.energy)}`,
    };
  },
};
