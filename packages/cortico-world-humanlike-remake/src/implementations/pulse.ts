/**
 * 心力（pulse）预审实现：精力、心境余温与重要日子。
 *
 * 从旧 src/modules/pulse 移植的核心语义（不 import 根 src）：
 * - 精力按本地时刻的生物钟曲线估算，心情只做小幅修正；
 * - 心境是「刚才那件事还没过去」的余温，按半衰期线性消退；
 * - 重要日子分一次性（YYYY-MM-DD）与每年循环（MM-DD）。
 *
 * 本票收紧的部分：
 * - 回执不报内部数值：不给精力百分比，也不给「还剩多少分钟」；只说档位、一句提示
 *   和有没有临近的日子。这些数字只用于内部估算，模型转述出去只会像仪表盘。
 * - 重要日子的编号可见、可按编号删除：日子本满了时错误提示的「先删掉几条」真的做得到。
 *
 * 群聊裁剪：模块声明 unless: [scene_group]，群里不挂载（见 module.yaml 的说明）。
 *
 * 精简掉的部分：碎碎念纸条、心头好、面板养成台、主动搭话由头。
 */
import type {
  ImplementationContext,
  ImplementationResult,
  RegisteredImplementation,
} from '../registry.ts';
import {
  ImplementationArgError,
  argText,
  clamp,
  clampText,
  daysBetween,
  loadState,
  localDate,
  localHour,
  nowOf,
  permissionsOf,
  recordOf,
  saveState,
  stringField,
  timezoneOf,
} from './shared.ts';

const STATE_NAME = 'pulse';
const STATE_VERSION = 1;
const MAX_MILESTONES = 50;

interface MoodState {
  mood: string;
  intensity: number;
  reason: string;
  setAt: number;
  decayMinutes: number;
}

interface Milestone {
  id: string;
  date: string;
  title: string;
  note?: string;
}

interface PulseData {
  version: 1;
  mood: MoodState | null;
  milestones: Milestone[];
  nextId: number;
}

const emptyData = (): PulseData => ({ version: STATE_VERSION, mood: null, milestones: [], nextId: 1 });

function moodOf(value: unknown): MoodState | null {
  const record = recordOf(value);
  if (record === undefined) return null;
  const mood = stringField(record, 'mood');
  const setAt = record['setAt'];
  if (mood === undefined || typeof setAt !== 'number' || !Number.isFinite(setAt)) return null;
  return {
    mood: mood.slice(0, 12),
    intensity: clamp(Number(record['intensity']) || 2, 1, 5),
    reason: stringField(record, 'reason')?.slice(0, 40) ?? '',
    setAt,
    decayMinutes: clamp(Number(record['decayMinutes']) || 120, 10, 720),
  };
}

function milestoneOf(value: unknown): Milestone | undefined {
  const item = recordOf(value);
  if (item === undefined) return undefined;
  const date = stringField(item, 'date');
  const title = stringField(item, 'title');
  if (date === undefined || title === undefined) return undefined;
  const note = stringField(item, 'note');
  return {
    id: stringField(item, 'id') ?? 'x',
    date,
    title,
    ...(note === undefined ? {} : { note }),
  };
}

function load(ctx: ImplementationContext): PulseData {
  const record = loadState(ctx, STATE_NAME, STATE_VERSION);
  if (record === undefined) return emptyData();
  const nextId = record['nextId'];
  return {
    version: STATE_VERSION,
    mood: moodOf(record['mood']),
    milestones: Array.isArray(record['milestones'])
      ? record['milestones'].flatMap((value) => milestoneOf(value) ?? [])
      : [],
    nextId: typeof nextId === 'number' && nextId > 0 ? nextId : 1,
  };
}

interface Energy {
  label: string;
  cue: string;
}

/** 生物钟精力：旧 pulse 的分段曲线，去掉周节律等外部输入；只外露档位，不外露百分比。 */
function energyAt(hour: number, mood: MoodState | null, now: Date): Energy {
  let base: number;
  if (hour >= 9 && hour < 11) base = 68 + ((hour - 9) / 2) * 18;
  else if (hour >= 11 && hour < 14) base = 86 - ((hour - 11) / 3) * 10;
  else if (hour >= 14 && hour < 18) base = 76 + ((hour - 14) / 4) * 14;
  else if (hour >= 18 && hour < 22.5) base = 88 - ((hour - 18) / 4.5) * 18;
  else if (hour >= 22.5) base = 70 - ((hour - 22.5) / 1.5) * 20;
  else if (hour < 1) base = 50 - hour * 12;
  else if (hour < 3.5) base = 38 - ((hour - 1) / 2.5) * 22;
  else base = 14;

  const live = liveMood(mood, now);
  if (live !== null) {
    if (/困|累|乏|没劲|倦/.test(live.mood)) base -= live.level * 4;
    else if (/开心|兴奋|爽|得意|来劲/.test(live.mood)) base += live.level * 3;
  }
  const percent = Math.round(clamp(base, 5, 100));
  if (percent >= 70) return { label: '精神不错', cue: '正常节奏接话' };
  if (percent >= 45) return { label: '略松散', cue: '语速放慢，不用写太满' };
  if (percent >= 25) return { label: '有点犯困', cue: '回话偏短，懒得展开' };
  return { label: '后半夜迷糊', cue: '能几个字说完绝不多打' };
}

interface LiveMood {
  mood: string;
  level: number;
  reason: string;
}

function liveMood(mood: MoodState | null, now: Date): LiveMood | null {
  if (mood === null) return null;
  const elapsed = Math.max(0, (now.getTime() - mood.setAt) / 60_000);
  if (elapsed >= mood.decayMinutes) return null;
  const ratio = 1 - elapsed / mood.decayMinutes;
  return {
    mood: mood.mood,
    level: Math.max(1, Math.round(mood.intensity * ratio)),
    reason: mood.reason,
  };
}

/** 重要日子还差几天；每年循环的按下一次算。 */
function daysLeft(date: string, today: string): number | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return daysBetween(today, date);
  }
  if (/^\d{2}-\d{2}$/.test(date)) {
    const year = today.slice(0, 4);
    const thisYear = `${year}-${date}`;
    const diff = daysBetween(today, thisYear);
    if (diff >= 0) return diff;
    const nextYear = `${Number(year) + 1}-${date}`;
    const next = daysBetween(today, nextYear);
    return next >= 0 ? next : null;
  }
  return null;
}

function upcoming(milestones: readonly Milestone[], today: string): Array<{ item: Milestone; days: number }> {
  return milestones
    .flatMap((item) => {
      const days = daysLeft(item.date, today);
      return days === null || days < 0 || days > 30 ? [] : [{ item, days }];
    })
    .sort((a, b) => a.days - b.days);
}

const dayText = (days: number): string =>
  days === 0 ? '就是今天' : days === 1 ? '明天' : `${days} 天后`;

export const PULSE_NOW: RegisteredImplementation = {
  id: 'builtin.pulse_now',
  description: '看她此刻的精力档位、还没散的心境余温和临近的重要日子。只读本地状态，不观察本机。',
  permissions: permissionsOf('builtin.pulse_now'),
  async run(_args, ctx): Promise<ImplementationResult> {
    const now = nowOf(ctx.now);
    const timezone = timezoneOf(ctx.timezone);
    const data = load(ctx);
    const energy = energyAt(localHour(now, timezone), data.mood, now);
    const mood = liveMood(data.mood, now);
    const soon = upcoming(data.milestones, localDate(now, timezone));

    return {
      text: [
        `精力：${energy.label}——${energy.cue}。`,
        mood === null
          ? '心境：平稳，没有余温。'
          : `心境：${mood.level >= 4 ? '很' : mood.level >= 2 ? '有点' : '微微'}${mood.mood}${mood.reason === '' ? '' : `（因为：${mood.reason}）`}，正在慢慢淡下去。`,
        soon.length === 0
          ? '近期重要日子：没有记录。'
          : `近期重要日子：${soon
              .slice(0, 3)
              .map(
                ({ item, days }) =>
                  `${dayText(days)}是「${item.title}」[${item.id}]${item.note === undefined ? '' : `（${item.note}）`}`,
              )
              .join('；')}。`,
        '这些只影响语气和篇幅，不改变事实：对方需要帮忙时照样尽力；它们也不替代长期关系。',
      ].join('\n'),
    };
  },
};

export const PULSE_UPDATE: RegisteredImplementation = {
  id: 'builtin.pulse_update',
  description:
    '更新心力状态：记一段心境余温、清掉它，加一个或删一个重要日子。写成功才回「记下了」。',
  permissions: permissionsOf('builtin.pulse_update'),
  async run(args, ctx): Promise<ImplementationResult> {
    const mood = argText(args['mood']);
    const reason = argText(args['reason']);
    const rawIntensity = args['intensity'];
    const rawDecay = args['decayMinutes'];
    const clearMood = args['clearMood'] === true;
    const milestoneDate = argText(args['milestoneDate']);
    const milestoneTitle = argText(args['milestoneTitle']);
    const milestoneNote = argText(args['milestoneNote']);
    const removeMilestone = argText(args['removeMilestone']);

    if (rawIntensity !== undefined && (typeof rawIntensity !== 'number' || !Number.isFinite(rawIntensity))) {
      throw new ImplementationArgError('intensity 必须是 1–5 的数字');
    }
    if (rawDecay !== undefined && (typeof rawDecay !== 'number' || !Number.isFinite(rawDecay))) {
      throw new ImplementationArgError('decayMinutes 必须是分钟数');
    }
    if (mood === '' && !clearMood && milestoneDate === '' && removeMilestone === '') {
      throw new ImplementationArgError('mood、clearMood、milestoneDate 或 removeMilestone 至少给一个');
    }
    if (milestoneDate !== '') {
      if (milestoneTitle === '') throw new ImplementationArgError('记日子时 milestoneTitle 不能为空');
      if (!/^(\d{4}-)?\d{2}-\d{2}$/.test(milestoneDate)) {
        throw new ImplementationArgError('milestoneDate 格式应为 YYYY-MM-DD（一次性）或 MM-DD（每年）');
      }
      const month = Number(milestoneDate.slice(-5, -3));
      const day = Number(milestoneDate.slice(-2));
      if (month < 1 || month > 12 || day < 1 || day > 31) {
        throw new ImplementationArgError(`milestoneDate 不是合法的月日：${milestoneDate}`);
      }
    }

    const data = load(ctx);
    // 先核对要删的编号：失败时不留下任何已改动的内存副本，也不落盘。
    const removeIndex =
      removeMilestone === '' ? -1 : data.milestones.findIndex((item) => item.id === removeMilestone);
    if (removeMilestone !== '' && removeIndex < 0) {
      return { text: `没有编号 ${removeMilestone} 的重要日子：用 pulse_now 看现有编号。`, failed: true };
    }

    const lines: string[] = [];
    if (clearMood) {
      data.mood = null;
      lines.push('心境余温清掉了。');
    }
    if (mood !== '') {
      const intensity = clamp(Math.round(Number(rawIntensity) || 2), 1, 5);
      const decayMinutes = clamp(Math.round(Number(rawDecay) || 120), 10, 720);
      data.mood = {
        mood: clampText(mood, 12),
        intensity,
        reason: clampText(reason, 40),
        setAt: nowOf(ctx.now).getTime(),
        decayMinutes,
      };
      lines.push(`记下心境：${data.mood.mood}（会慢慢淡下去）。`);
    }
    if (milestoneDate !== '') {
      if (data.milestones.length >= MAX_MILESTONES) {
        return { text: `日子本已经满了（${MAX_MILESTONES} 条），先用 removeMilestone 删掉几条。`, failed: true };
      }
      const item: Milestone = {
        id: `d${data.nextId++}`,
        date: milestoneDate,
        title: clampText(milestoneTitle, 24),
        ...(milestoneNote === '' ? {} : { note: clampText(milestoneNote, 40) }),
      };
      data.milestones.push(item);
      lines.push(`记下重要日子 [${item.id}]：${item.date} ${item.title}。`);
    }
    if (removeIndex >= 0) {
      const [removed] = data.milestones.splice(removeIndex, 1);
      lines.push(`删掉了重要日子 [${removed!.id}]：${removed!.date} ${removed!.title}。`);
    }
    // 先写盘，再回成功文案。
    saveState(ctx, STATE_NAME, data);
    return { text: lines.join('\n') };
  },
};
