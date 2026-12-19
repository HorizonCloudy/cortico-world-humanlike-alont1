/**
 * 情绪维护面板 RPC：状态、人物、记忆、场景/保留期/预算设置与删除/导出。
 *
 * 约定（与记忆/社交面板一致）：
 * - 读方法失败直接抛错；写方法成功后返回结果对象，参数不合法抛错，不假装成功。
 * - 参数逐项校验类型与范围，未知字段拒绝，不静默忽略。
 * - 写方法先过 env.assertWritable()（写权不在本世界时抛错）。
 * - 面板不联网、不调模型；检索只用本地关键词。
 * - 面板是档案主人的界面，不受当轮发言人作用域限制；按人删除/导出仍只处理一个明确的人。
 */
import type { PanelPort } from '../../registry.ts';
import type { ImplementationState } from '../../state.ts';
import { intArg, noArgs, textArg } from '../panel-args.ts';
import { band, snapshotAxes } from '../axes.ts';
import { sceneOf, SCENE_NAMES, type SceneName } from '../shared.ts';
import {
  EMOTION_MAX_BUDGET,
  EMOTION_MIN_BUDGET,
  EMOTION_STATE_NAME,
  type EmotionData,
} from './types.ts';
import {
  deletePersonEmotion,
  emptyEmotionData,
  exportBundle,
  readEmotionArchive,
  retentionDaysOf,
  sweepRetention,
  trimMemories,
  trimPeople,
  type EmotionScope,
} from './store.ts';

/** 面板 id；world.ts 的 webUi 声明与 webui/client.js 共用。 */
export const EMOTION_PANEL = 'emotion';

/** 面板自己管理的偏好键：模块开关 emotion.enabled 必须走 setModule。 */
export const EMOTION_PANEL_KEYS = [
  'emotion.scene',
  'emotion.retentionDays',
  'emotion.promptBudget',
] as const;
export type EmotionPanelKey = (typeof EMOTION_PANEL_KEYS)[number];
export const EMOTION_MODULE_SWITCH_KEY = 'emotion.enabled';

/** 面板展示的后端事实：默认零模型、零联网。 */
export const EMOTION_PANEL_FACTS = { llm: 'off', network: 'off' } as const;

export interface EmotionPanelEnvironment {
  readonly state: ImplementationState;
  readonly now: () => number;
  /** 写权不在本世界时抛错。 */
  readonly assertWritable: () => void;
  /** 壳自己的面板值（只读）。 */
  readonly panel: PanelPort<EmotionPanelKey>;
  /** 写面板值（由壳落到 settings.json 的 panel 段）；模块开关键一律拒绝。 */
  readonly setPanel: (key: EmotionPanelKey, value: unknown) => void;
  /** 当前包/模块信息，只用于状态显示。 */
  readonly pack: () => { id: string; version: string; moduleId: string; mounted: boolean } | null;
}

interface Method {
  readonly write: boolean;
  run(env: EmotionPanelEnvironment, args: unknown[]): unknown;
}

function readData(env: EmotionPanelEnvironment): EmotionData {
  const archive = readEmotionArchive(env.state.read(EMOTION_STATE_NAME));
  if (archive.discarded !== undefined) throw new Error(`情绪档案不可用：${archive.discarded}`);
  return archive.data;
}

function writeData(env: EmotionPanelEnvironment, data: EmotionData): void {
  env.assertWritable();
  env.state.write(EMOTION_STATE_NAME, data);
}

function sceneArg(value: unknown): SceneName {
  const scene = SCENE_NAMES.find((name) => name === value);
  if (scene === undefined) {
    throw new Error(`未知场景预设：${JSON.stringify(value)}（可用：${SCENE_NAMES.join('、')}）`);
  }
  return scene;
}

function budgetOfPanel(env: EmotionPanelEnvironment): number {
  const raw = env.panel('emotion.promptBudget');
  const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : 320;
  return Math.max(EMOTION_MIN_BUDGET, Math.min(EMOTION_MAX_BUDGET, Math.floor(value)));
}

function retentionOfPanel(env: EmotionPanelEnvironment): number {
  return retentionDaysOf(env.panel('emotion.retentionDays'));
}

/** 面板里的作用域：只用于本面板的导出，不参与当轮判定。 */
function panelScope(person: string | undefined, group: string | undefined): EmotionScope {
  return {
    conversationKey: person === undefined ? (group ?? 'panel') : `private:${person}`,
    channel: person !== undefined ? 'private' : group !== undefined ? 'group' : 'unknown',
    ...(person === undefined ? {} : { person }),
    ...(group === undefined ? {} : { group }),
    work: false,
    scene: 'default',
  };
}

const METHODS: Readonly<Record<string, Method>> = {
  snapshot: {
    write: false,
    run: (env, args) => {
      noArgs(args, 'snapshot');
      const data = readData(env);
      return {
        pack: env.pack(),
        scene: sceneOf(env.panel('emotion.scene')),
        scenes: [...SCENE_NAMES],
        retentionDays: retentionOfPanel(env),
        budgetChars: budgetOfPanel(env),
        facts: EMOTION_PANEL_FACTS,
        counts: {
          people: Object.keys(data.people).length,
          memories: data.memories.length,
          tombstones: data.tombstones.length,
          regulation: data.regulationLog.length,
        },
        people: Object.values(data.people)
          .sort((a, b) => b.at - a.at)
          .slice(0, 20)
          .map((person) => ({
            id: person.id,
            samples: person.samples,
            at: person.at,
            summary: [...snapshotAxes(person.axes, env.now())]
              .filter(([, value]) => band(value) !== '')
              .map(([key, value]) => `${key}${band(value)}`)
              .join('、'),
          })),
        memories: [...data.memories]
          .sort((a, b) => b.at - a.at)
          .slice(0, 10)
          .map((memory) => ({
            id: memory.id,
            at: memory.at,
            label: memory.label,
            why: memory.why,
            personId: memory.personId ?? null,
            groupId: memory.groupId ?? null,
          })),
      };
    },
  },
  people: {
    write: false,
    run: (env, args) => {
      noArgs(args, 'people');
      return Object.values(readData(env).people)
        .sort((a, b) => b.at - a.at)
        .slice(0, 50)
        .map((person) => ({ id: person.id, at: person.at, samples: person.samples }));
    },
  },
  memories: {
    write: false,
    run: (env, args) => {
      const query = args[0] === undefined ? '' : textArg(args[0], 'query').toLowerCase();
      return [...readData(env).memories]
        .filter((memory) => query === '' || `${memory.why} ${memory.evidence ?? ''} ${memory.label}`.toLowerCase().includes(query))
        .sort((a, b) => b.at - a.at)
        .slice(0, 50)
        .map((memory) => ({
          id: memory.id,
          at: memory.at,
          label: memory.label,
          why: memory.why,
          channel: memory.channel,
          personId: memory.personId ?? null,
          groupId: memory.groupId ?? null,
        }));
    },
  },
  exportPerson: {
    write: false,
    run: (env, args) => {
      const person = textArg(args[0], 'person');
      const data = readData(env);
      return exportBundle(data, panelScope(person, undefined), env.now(), retentionOfPanel(env));
    },
  },
  setScene: {
    write: true,
    run: (env, args) => {
      const scene = sceneArg(args[0]);
      env.assertWritable();
      env.setPanel('emotion.scene', scene);
      return { scene, saved: true, text: `场景预设已保存：${scene}` };
    },
  },
  setRetention: {
    write: true,
    run: (env, args) => {
      const days = intArg(args[0], 'days', 7, 3650);
      env.assertWritable();
      env.setPanel('emotion.retentionDays', days);
      return { days, saved: true, text: `保留期已保存：${days} 天` };
    },
  },
  setBudget: {
    write: true,
    run: (env, args) => {
      const chars = intArg(args[0], 'chars', EMOTION_MIN_BUDGET, EMOTION_MAX_BUDGET);
      env.assertWritable();
      env.setPanel('emotion.promptBudget', chars);
      return { chars, saved: true, text: `注入预算已保存：${chars} 字` };
    },
  },
  deletePerson: {
    write: true,
    run: (env, args) => {
      const person = textArg(args[0], 'person');
      const data = readData(env);
      const count = deletePersonEmotion(data, person, env.now());
      writeData(env, data);
      return { person, memories: count, text: `已删除 ${person} 的情绪档案（${count} 条记忆）。` };
    },
  },
  deleteAll: {
    write: true,
    run: (env, args) => {
      if (args[0] !== true) throw new Error('deleteAll 需要显式传 true');
      const data = readData(env);
      Object.assign(data, emptyEmotionData());
      writeData(env, data);
      return { cleared: true, text: '情绪档案已清空（文件保留为空档）。' };
    },
  },
  maintain: {
    write: true,
    run: (env, args) => {
      noArgs(args, 'maintain');
      const data = readData(env);
      const removed = sweepRetention(data, env.now(), retentionOfPanel(env));
      const evicted = trimMemories(data) + trimPeople(data);
      writeData(env, data);
      return { removed, evicted, text: `维护完成：清理 ${removed.memories} 条记忆、淘汰 ${evicted} 项。` };
    },
  },
};

export function invokeEmotionPanel(env: EmotionPanelEnvironment, method: string, args: unknown[]): unknown {
  const entry = METHODS[method];
  if (entry === undefined) throw new Error(`未知的情绪面板方法：${method}`);
  return entry.run(env, args);
}

/** 面板方法表：测试用它断言每个方法都存在，不另抄一份名单。 */
export function emotionPanelMethods(): string[] {
  return Object.keys(METHODS).sort();
}
