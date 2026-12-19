/**
 * 口风校准面板 RPC：查看与设置偏好、按谈话/家族删除、按保留期清理。
 *
 * 约定（与记忆/社交/情绪/语料面板一致）：
 * - 读方法失败直接抛错；写方法成功后返回结果对象，参数不合法抛错，不假装成功。
 * - 参数逐项校验类型与范围，未知字段拒绝，不静默忽略。
 * - 写方法先过 env.assertWritable()（写权不在本世界时抛错）。
 * - 面板不联网、不调模型；只碰本模块的状态命名空间与壳自己的面板值。
 * - 面板是档案主人的界面，不受当轮发言人作用域限制：删除必须明确指定范围。
 */
import type { PanelPort } from '../../registry.ts';
import type { ImplementationState } from '../../state.ts';
import { compareCodePoints } from 'humanlike-playbook-schema';
import { intArg, noArgs } from '../panel-args.ts';
import { SCENE_NAMES, sceneOf, type SceneName } from '../shared.ts';
import {
  HUMANIZER_DEFAULT_BUDGET,
  HUMANIZER_MAX_BUDGET,
  HUMANIZER_MAX_TELLS,
  HUMANIZER_MAX_TELLS_MAX,
  HUMANIZER_MAX_TELLS_MIN,
  HUMANIZER_MIN_BUDGET,
  HUMANIZER_MIN_SAMPLES,
  HUMANIZER_MIN_SAMPLES_MAX,
  HUMANIZER_MIN_SAMPLES_MIN,
  HUMANIZER_RETENTION_DAYS,
  HUMANIZER_RETENTION_MAX,
  HUMANIZER_RETENTION_MIN,
  HUMANIZER_STATE_NAME,
  budgetOf,
  cutoffOf,
  deleteAllProfiles,
  deleteConversation,
  deleteFamily,
  loadHumanizerArchive,
  maxTellsOf,
  minSamplesOf,
  profileFresh,
  profileKeyOf,
  profileSummary,
  retentionDaysOf,
  saveHumanizerArchive,
  sweepRetention,
  type HumanizerData,
} from './profile.ts';

/** 面板 id；world.ts 的 invoke 路由与测试共用。 */
export const HUMANIZER_PANEL = 'humanizer';

/** 面板事实：零模型调用、零联网（面板只读本机档案）。 */
export const HUMANIZER_PANEL_FACTS = { llm: 'off', network: 'off' } as const;

/** 面板自己管理的偏好键：模块开关 humanizer.enabled 必须走 setModule。 */
export const HUMANIZER_PANEL_KEYS = [
  'humanizer.scene',
  'humanizer.retentionDays',
  'humanizer.minSamples',
  'humanizer.maxTells',
  'humanizer.promptBudget',
] as const;
export type HumanizerPanelKey = (typeof HUMANIZER_PANEL_KEYS)[number];

/** 模块开关键：不属于面板偏好。 */
export const HUMANIZER_MODULE_SWITCH_KEY = 'humanizer.enabled';

/** 面板默认值：面板快照与浏览器端「恢复默认」共用，不各抄一份。 */
export const HUMANIZER_PANEL_DEFAULTS = {
  scene: 'default',
  retentionDays: HUMANIZER_RETENTION_DAYS,
  minSamples: HUMANIZER_MIN_SAMPLES,
  maxTells: HUMANIZER_MAX_TELLS,
  promptBudget: HUMANIZER_DEFAULT_BUDGET,
} as const satisfies {
  scene: SceneName;
  retentionDays: number;
  minSamples: number;
  maxTells: number;
  promptBudget: number;
};

export interface HumanizerPanelEnvironment {
  readonly state: ImplementationState;
  readonly now: () => number;
  /** 写权不在本世界时抛错。 */
  readonly assertWritable: () => void;
  /** 壳自己的面板值（只读）。 */
  readonly panel: PanelPort<HumanizerPanelKey>;
  /** 写面板值（由壳落到 settings.json 的 panel 段）。 */
  readonly setPanel: (key: HumanizerPanelKey, value: unknown) => void;
  /** 当前包/模块信息，只用于状态显示。 */
  readonly pack: () => { id: string; version: string; moduleId: string; mounted: boolean } | null;
}

interface Method {
  readonly write: boolean;
  run(env: HumanizerPanelEnvironment, args: unknown[]): unknown;
}

/** 面板快照里的档案摘要；测试与面板共用，不手抄一份形状。 */
export function panelProfiles(
  data: HumanizerData,
  view: { readonly now: number; readonly retentionDays: number },
): Array<{
  conversation: string;
  family: string;
  label: string;
  samples: number;
  summary: string;
}> {
  return Object.values(data.profiles)
    .filter((profile) => profileFresh(profile, view.now, view.retentionDays))
    .sort(
      (a, b) =>
        b.at - a.at ||
        // 两段用 \u0000 拼，前缀不会互相串；比较按码点，不随 locale 变。
        compareCodePoints(
          profileKeyOf(a.conversation, a.family),
          profileKeyOf(b.conversation, b.family),
        ),
    )
    .map((profile) => ({
      conversation: profile.conversation,
      family: profile.family,
      label: profile.label,
      samples: profile.samples,
      summary: profileSummary(profile),
    }));
}

/** 超期条数：读路径只过滤，不返回、也不顺手写回。 */
export function expiredCountOf(data: HumanizerData, now: number, retentionDays: number): number {
  const cutoff = cutoffOf(now, retentionDays);
  return Object.values(data.profiles).filter((profile) => profile.at < cutoff).length;
}

function readData(env: HumanizerPanelEnvironment): HumanizerData {
  const archive = loadHumanizerArchive(env.state);
  if (archive.discarded !== undefined) throw new Error(`口风档案不可用：${archive.discarded}`);
  return archive.data;
}

function writeData(env: HumanizerPanelEnvironment, data: HumanizerData): void {
  env.assertWritable();
  saveHumanizerArchive(env.state, data);
}

function sceneArg(value: unknown): SceneName {
  const scene = SCENE_NAMES.find((name) => name === value);
  if (scene === undefined) {
    throw new Error(`未知场景预设：${JSON.stringify(value)}（可用：${SCENE_NAMES.join('、')}）`);
  }
  return scene;
}

/** 删除范围：必须明确给一个，不接受空对象（那等于全删）。 */
interface ResetTarget {
  readonly all?: true;
  readonly conversation?: string;
  readonly family?: string;
}

function resetTargetOf(value: unknown): ResetTarget {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('reset 需要一个范围对象：{all:true} / {conversation} / {family}');
  }
  const record = value as Record<string, unknown>;
  const known = new Set(['all', 'conversation', 'family']);
  for (const key of Object.keys(record)) {
    if (!known.has(key)) throw new Error(`reset 不认识字段：${key}`);
  }
  const all = record['all'] === true;
  const conversation = typeof record['conversation'] === 'string' ? record['conversation'].trim() : '';
  const family = typeof record['family'] === 'string' ? record['family'].trim() : '';
  const selected = [all, conversation !== '', family !== ''].filter(Boolean).length;
  if (selected !== 1) throw new Error('reset 必须且只能指定 all、conversation、family 之一');
  return {
    ...(all ? { all: true as const } : {}),
    ...(conversation === '' ? {} : { conversation }),
    ...(family === '' ? {} : { family }),
  };
}

const METHODS: Readonly<Record<string, Method>> = {
  snapshot: {
    write: false,
    run: (env, args) => {
      noArgs(args, 'snapshot');
      const data = readData(env);
      const now = env.now();
      const retentionDays = retentionDaysOf(env.panel('humanizer.retentionDays'));
      return {
        pack: env.pack(),
        scene: sceneOf(env.panel('humanizer.scene')),
        scenes: [...SCENE_NAMES],
        retentionDays,
        minSamples: minSamplesOf(env.panel('humanizer.minSamples')),
        maxTells: maxTellsOf(env.panel('humanizer.maxTells')),
        promptBudget: budgetOf(env.panel('humanizer.promptBudget')),
        defaults: { ...HUMANIZER_PANEL_DEFAULTS },
        facts: HUMANIZER_PANEL_FACTS,
        stateFile: HUMANIZER_STATE_NAME,
        // 超期档案只在这里过滤展示，不写回：保留期清理要用户显式 prune。
        profiles: panelProfiles(data, { now, retentionDays }),
        expired: expiredCountOf(data, now, retentionDays),
        // 认不出的条目原样留在档案里（写回不丢），这里只报条数。
        unreadable: Object.keys(data.unreadable).length,
        cursor: data.lastCursor,
      };
    },
  },
  setScene: {
    write: true,
    run: (env, args) => {
      const scene = sceneArg(args[0]);
      env.assertWritable();
      env.setPanel('humanizer.scene', scene);
      return { scene, saved: true, text: `场景预设已保存：${scene}` };
    },
  },
  setRetention: {
    write: true,
    run: (env, args) => {
      const days = intArg(args[0], 'days', HUMANIZER_RETENTION_MIN, HUMANIZER_RETENTION_MAX);
      env.assertWritable();
      env.setPanel('humanizer.retentionDays', days);
      return { days, saved: true, text: `保留期已保存：${days} 天` };
    },
  },
  setMinSamples: {
    write: true,
    run: (env, args) => {
      const samples = intArg(
        args[0],
        'samples',
        HUMANIZER_MIN_SAMPLES_MIN,
        HUMANIZER_MIN_SAMPLES_MAX,
      );
      env.assertWritable();
      env.setPanel('humanizer.minSamples', samples);
      return { samples, saved: true, text: `最少样本数已保存：${samples}` };
    },
  },
  setMaxTells: {
    write: true,
    run: (env, args) => {
      const tells = intArg(args[0], 'tells', HUMANIZER_MAX_TELLS_MIN, HUMANIZER_MAX_TELLS_MAX);
      env.assertWritable();
      env.setPanel('humanizer.maxTells', tells);
      return { tells, saved: true, text: `一行最多列几条已保存：${tells}` };
    },
  },
  setBudget: {
    write: true,
    run: (env, args) => {
      const chars = intArg(args[0], 'chars', HUMANIZER_MIN_BUDGET, HUMANIZER_MAX_BUDGET);
      env.assertWritable();
      env.setPanel('humanizer.promptBudget', chars);
      return { chars, saved: true, text: `提示预算已保存：${chars} 字` };
    },
  },
  reset: {
    write: true,
    run: (env, args) => {
      if (args.length !== 1) throw new Error('reset 只接受一个范围对象');
      const target = resetTargetOf(args[0]);
      // 写方法先核写权，哪怕这次没有可删的条目。
      env.assertWritable();
      const data = readData(env);
      const removed =
        target.all === true
          ? deleteAllProfiles(data)
          : target.conversation !== undefined
            ? deleteConversation(data, target.conversation)
            : deleteFamily(data, target.family ?? '');
      if (removed > 0) writeData(env, data);
      return { removed };
    },
  },
  prune: {
    write: true,
    run: (env, args) => {
      noArgs(args, 'prune');
      // 写方法先核写权，哪怕这次没有超期条目。
      env.assertWritable();
      const data = readData(env);
      const removed = sweepRetention(data, env.now(), retentionDaysOf(env.panel('humanizer.retentionDays')));
      if (removed > 0) writeData(env, data);
      return { removed };
    },
  },
};

/** 面板 RPC 入口：未知方法直接拒绝。 */
export function invokeHumanizerPanel(
  env: HumanizerPanelEnvironment,
  method: string,
  args: unknown[],
): unknown {
  const found = METHODS[method];
  if (found === undefined) throw new Error(`未知的面板方法：${method}`);
  return found.run(env, args);
}

/** 面板方法名：测试与文档共用。 */
export const HUMANIZER_PANEL_METHODS = Object.keys(METHODS);
