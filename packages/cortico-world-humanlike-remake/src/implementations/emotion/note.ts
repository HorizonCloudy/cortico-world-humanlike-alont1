/**
 * 情绪作用域、场景预设与当轮附注。
 *
 * 隐私红线在这里落地：
 * - 按人的感受与情绪记忆只在本人私聊里出现（personVisible）；
 * - 群聊只给群级情绪记忆与她自己的状态，不带任何人的私聊内容；
 * - 工作场景不注入按人的私人内容；quiet 预设不注入任何动态内容（工具照常可用）；
 * - 情绪只影响她自己的语气与话量：附注里没有「他在生气」这类对他人的判断。
 *
 * 调节策略用 Gross 过程模型的四类（情境选择、注意分配、认知重评、表达抑制），
 * 只选择她自己的表达方式，不假装情绪消失，也不改任何人的感受。
 */
import {
  clampBudgetValue,
  localDate,
  sceneAllows,
  sceneOf,
  speakerScopeOf,
  truncateByLines,
  type SceneName,
} from '../shared.ts';
import { moduleScopeOf, type ModuleScope } from '../scope-bridge.ts';
import type { DataPlanePort } from '../../data-plane.ts';
import { activeAxes, snapshotAxes } from '../axes.ts';
import {
  describeAxes,
  memoriesInScope,
  personVisible,
  rankMemories,
  retentionDaysOf,
  type EmotionScope,
} from './store.ts';
import {
  AXIS_BY_KEY,
  EMOTION_DEFAULT_BUDGET,
  EMOTION_MAX_BUDGET,
  EMOTION_MIN_BUDGET,
  REGULATION_LABELS,
  type AxisKey,
  type EmotionData,
  type Regulation,
} from './types.ts';

/** 默认注入预算的夹取：面板值非数字时用默认；上下限与面板 fields.yaml 一致。 */
export function budgetOf(value: unknown): number {
  return clampBudgetValue(value, EMOTION_MIN_BUDGET, EMOTION_MAX_BUDGET, EMOTION_DEFAULT_BUDGET);
}

/**
 * 由当轮事实构造作用域：身份只认信封里的发言人 id，不接受模型自报。
 * 一人一批才是「当前发言人」；一批里有多个就只保留群级能力。
 * 范围判定走五词模型（moduleScopeOf），旧字段只为展示与场景预设保留。
 */
export function emotionScopeOf(
  senderKeys: ReadonlySet<string>,
  speakers: ReadonlySet<string>,
  triggers: ReadonlySet<string>,
  sessionId: string,
  scene: SceneName = 'default',
  options: {
    readonly pack?: string;
    readonly now?: number;
    readonly retentionDays?: number;
    readonly dataPlane?: DataPlanePort;
  } = {},
): EmotionScope {
  const base = speakerScopeOf(senderKeys, speakers, triggers, sessionId);
  const module: ModuleScope = moduleScopeOf({
    ...(options.pack === undefined ? {} : { pack: options.pack }),
    sessionId,
    senderKeys,
    speakerIds: speakers,
    triggers,
    scene,
    now: options.now ?? 0,
    ...(options.retentionDays === undefined ? {} : { retentionDays: options.retentionDays }),
    ...(options.dataPlane === undefined ? {} : { dataPlane: options.dataPlane }),
  });
  const location = module.request.location;
  return {
    conversationKey: base.conversationKey,
    channel: location?.kind ?? base.channel,
    ...(base.person === undefined ? {} : { person: base.person }),
    ...(location?.kind === 'group' ? { group: `group:${location.id}` } : {}),
    work: module.work,
    scene,
    module,
  };
}

/**
 * Gross 过程模型的极简选择器：只决定「此刻更接近哪种调节」，并如实记录强度。
 * 规则顺序固定，结果确定；强度是启发式，不是测量值。
 */
export function regulate(values: ReadonlyMap<AxisKey, number>): Regulation {
  const level = (key: AxisKey): number => values.get(key) ?? (AXIS_BY_KEY.get(key)?.base ?? 0);
  const active = activeAxes(values);
  const top = active[0];
  if (top === undefined) {
    return { strategy: 'none', label: REGULATION_LABELS.none, intensity: 0, line: '' };
  }
  const intensity = Math.round(Math.min(0.9, Math.max(0.2, top.excess * 1.6)) * 100) / 100;
  const anger = level('anger');
  const disgust = level('disgust');
  const sadness = level('sadness');
  const fear = level('fear');
  const joy = level('joy');
  const anticipation = level('anticipation');
  const trust = level('trust');

  if ((anger >= 0.45 || disgust >= 0.45) && fear < 0.35) {
    return {
      strategy: 'expressive-suppression',
      label: REGULATION_LABELS['expressive-suppression'],
      intensity,
      line: '有股火，先压着：话短一点，不把刺话放出来。',
    };
  }
  if (sadness >= 0.35 || fear >= 0.35) {
    return {
      strategy: 'attention-deployment',
      label: REGULATION_LABELS['attention-deployment'],
      intensity,
      line: '先不盯着那件事，缓一缓再说：不追问，也不把情绪倒出去。',
    };
  }
  if (top.excess >= 0.1 && (trust >= 0.25 || sadness >= 0.2)) {
    return {
      strategy: 'cognitive-reappraisal',
      label: REGULATION_LABELS['cognitive-reappraisal'],
      intensity,
      line: '试着换个角度：先把事和人的意图分开，不急着下结论。',
    };
  }
  if (joy >= 0.3 || anticipation >= 0.3) {
    return {
      strategy: 'situation-selection',
      label: REGULATION_LABELS['situation-selection'],
      intensity,
      line: '心情是亮的，顺着这个话头聊；不替别人定义感受。',
    };
  }
  return { strategy: 'none', label: REGULATION_LABELS.none, intensity: 0, line: '' };
}

export interface EmotionNoteOptions {
  readonly budget?: number;
  /** 本批最后一封来信的本人正文：情绪记忆检索的查询。 */
  readonly latestText?: string;
  readonly now: number;
  readonly timezone?: string;
  readonly retentionDays?: number;
}

const HEADER = '## 这会儿的感觉（只影响你自己的语气）';

/** 一行日期：MM-DD，用宿主时区。 */
function stampOf(at: number, timezone: string | undefined): string {
  return localDate(new Date(at), timezone ?? 'UTC').slice(5);
}

/**
 * 渲染当轮情绪附注；没有可给的内容或场景不允许时返回 undefined（不投空块）。
 * 只读档案，不写任何状态。
 */
export function renderEmotionNote(
  data: EmotionData,
  scope: EmotionScope,
  options: EmotionNoteOptions,
): string | undefined {
  if (!sceneAllows(scope.scene, scope.channel, scope.work)) return undefined;
  const budget = budgetOf(options.budget);
  if (budget <= 0) return undefined;
  const retentionDays = retentionDaysOf(options.retentionDays);
  const now = options.now;

  const lines: string[] = [];
  const selfValues = snapshotAxes(data.self, now);
  const selfActive = activeAxes(selfValues);
  lines.push(selfActive.length === 0 ? '- 此刻：平稳，没有哪条明显起来。' : `- 此刻：${describeAxes(selfActive)}。`);
  const top = selfActive[0];
  if (top !== undefined) lines.push(`- 最明显：${top.label}（${top.up}）。`);

  // 按人的相处感受只在本人私聊里出现；群聊与工作场景一个字都不带。
  if (scope.person !== undefined && personVisible(scope, scope.person)) {
    const person = data.people[scope.person];
    if (person !== undefined) {
      const personActive = activeAxes(snapshotAxes(person.axes, now));
      if (personActive.length > 0) {
        lines.push(`- 对这个人的感受：${describeAxes(personActive, 3)}（只是你自己的感受）。`);
      }
    }
  }

  const regulation = regulate(selfValues);
  if (regulation.strategy !== 'none') {
    lines.push(`- 调节：${regulation.label}（${regulation.line}）`);
  }

  // 只有真的过了相关度下限才说「想起」：空查询或不相干时不硬凑一条。
  const query = (options.latestText ?? '').trim();
  const recalled =
    query === ''
      ? undefined
      : rankMemories(memoriesInScope(data, scope, now, retentionDays), query, 1, now)[0];
  if (recalled !== undefined) {
    const why = recalled.why === '' ? '' : `；因为：${recalled.why}`;
    const evidence = recalled.evidence === undefined ? '' : `；依据：${recalled.evidence}`;
    lines.push(`- 想起：${stampOf(recalled.at, options.timezone)} ${recalled.label}${why}${evidence}`);
  }

  // 硬上限：标题也算在预算里；与 social 共用同一段按行截断。
  return truncateByLines(HEADER, lines, budget);
}
