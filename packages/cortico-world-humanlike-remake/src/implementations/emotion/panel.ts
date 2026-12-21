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
import { deletionRefusals, type DataPlanePort } from '../../data-plane.ts';
import type { ScopeDescriptor } from 'humanlike-playbook-schema';
import { intArg, noArgs, textArg } from '../panel-args.ts';
import { activeAxes, band, snapshotAxes } from '../axes.ts';
import { DAY_MS, sceneOf, SCENE_NAMES, type SceneName } from '../shared.ts';
import { DEFAULT_MODULE_PACK, type ModuleScope } from '../scope-bridge.ts';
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
  /** 管理面数据面端口：按显式请求范围绑定判定、删除级联与导出审计。 */
  readonly dataPlane?: (request: ScopeDescriptor) => DataPlanePort;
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

/** 读路径只给保留期内的内容：超期的等维护清理，但面板不再显示它的正文。 */
function readFresh(env: EmotionPanelEnvironment): EmotionData {
  const data = readData(env);
  const cutoff = env.now() - retentionOfPanel(env) * DAY_MS;
  return {
    ...data,
    people: Object.fromEntries(Object.entries(data.people).filter(([, person]) => person.at >= cutoff)),
    memories: data.memories.filter((memory) => memory.at >= cutoff),
  };
}

function retentionOfPanel(env: EmotionPanelEnvironment): number {
  return retentionDaysOf(env.panel('emotion.retentionDays'));
}

/**
 * 面板里的作用域：管理面没有当轮上下文，范围只来自显式参数。
 * person 单独出现是合法的（管理面），group 收窄到群位置。
 */
function panelScope(
  person: string | undefined,
  group: string | undefined,
  env: EmotionPanelEnvironment,
): EmotionScope {
  const pack = env.pack()?.id ?? DEFAULT_MODULE_PACK;
  const groupId = group === undefined ? undefined : group.startsWith('group:') ? group.slice('group:'.length) : group;
  const request: ScopeDescriptor = {
    pack,
    ...(groupId === undefined ? {} : { location: { kind: 'group', id: groupId } }),
    ...(person === undefined
      ? {}
      : { location: { kind: 'private', id: person }, subject: person }),
  };
  const port = env.dataPlane?.(request);
  const module: ModuleScope = {
    pack,
    request,
    speakers: new Set<string>(),
    work: false,
    scene: 'default',
    plane: 'management',
    now: env.now(),
    ...(port === undefined ? {} : { dataPlane: port }),
    notes: [],
  };
  return {
    conversationKey: person === undefined ? (group ?? 'panel') : `private:${person}`,
    channel: person !== undefined ? 'private' : group !== undefined ? 'group' : 'unknown',
    ...(person === undefined ? {} : { person }),
    ...(group === undefined ? {} : { group }),
    work: false,
    scene: 'default',
    module,
  };
}

/** 面板删除后的级联：墓碑与回执/主动联系历史脱敏；失败只说明原因，不回滚删除。 */
function cascadePanel(
  env: EmotionPanelEnvironment,
  scope: EmotionScope,
  memories: readonly import('./types.ts').EmotionMemory[],
  extra: { readonly person?: string; readonly group?: string },
): string | undefined {
  const deletion = scope.module.dataPlane?.deletion;
  if (deletion === undefined || memories.length === 0) return undefined;
  try {
    return deletionRefusals(deletion.onDelete({
      records: memories.map((memory) => ({
        id: memory.id,
        text: `${memory.why} ${memory.evidence ?? ''}`.trim() || memory.label,
        scope: {
          pack: scope.module.pack,
          ...(memory.scope ?? {}),
          ...(memory.scope === undefined
            ? memory.personId !== undefined
              ? { location: { kind: 'private' as const, id: memory.personId }, subject: memory.personId }
              : memory.groupId !== undefined
                ? { location: { kind: 'group' as const, id: memory.groupId.replace(/^group:/, '') } }
                : {}
            : {}),
        },
      })),
      scope: scope.module.request,
      ...extra,
    }));
  } catch (error) {
    // 级联失败不改变「档案已删除」这一事实，但要在回执里说清楚。
    return error instanceof Error ? error.message : String(error);
  }
}

const METHODS: Readonly<Record<string, Method>> = {
  snapshot: {
    write: false,
    run: (env, args) => {
      noArgs(args, 'snapshot');
      const data = readFresh(env);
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
            // 只列明显起来的轴，并且用中文轴名：没动过的基线不该显示成「trust低」。
            summary: activeAxes(snapshotAxes(person.axes, env.now()))
              .map((axis) => `${axis.label}${band(axis.value, axis.value - axis.excess)}`)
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
      return Object.values(readFresh(env).people)
        .sort((a, b) => b.at - a.at)
        .slice(0, 50)
        .map((person) => ({ id: person.id, at: person.at, samples: person.samples }));
    },
  },
  memories: {
    write: false,
    run: (env, args) => {
      // 清空输入框就是「不过滤」：空串不是参数错误。
      const raw = args[0] === undefined ? '' : typeof args[0] === 'string' ? args[0] : textArg(args[0], 'query');
      const query = raw.trim().toLowerCase();
      return [...readFresh(env).memories]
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
      return exportBundle(data, panelScope(person, undefined, env), env.now(), retentionOfPanel(env));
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
      const scope = panelScope(person, undefined, env);
      const doomed = data.memories.filter((memory) => memory.personId === person);
      const count = deletePersonEmotion(data, person, env.now());
      writeData(env, data);
      const refusals = cascadePanel(env, scope, doomed, { person });
      return {
        person,
        memories: count,
        text:
          `已删除 ${person} 的情绪档案（${count} 条记忆）。` +
          (refusals === undefined ? '' : `（级联没做完：${refusals}）`),
        ...(refusals === undefined ? {} : { cascadeError: refusals }),
      };
    },
  },
  deleteAll: {
    write: true,
    run: (env, args) => {
      if (args[0] !== true) throw new Error('deleteAll 需要显式传 true');
      const data = readData(env);
      const doomed = [...data.memories];
      const scope = panelScope(undefined, undefined, env);
      // id 只增不复用：清空后重发 e1 会撞上壳层墓碑（按 id 压制），新记忆会整段隐身。
      const nextId = Math.max(
        data.nextId,
        ...data.tombstones.map((item) => (Number.parseInt(item.id.replace(/^e/, ''), 10) || 0) + 1),
      );
      Object.assign(data, emptyEmotionData());
      data.nextId = nextId;
      writeData(env, data);
      const refusals = cascadePanel(env, scope, doomed, {});
      return {
        cleared: true,
        text:
          '情绪档案已清空（文件保留为空档）。' +
          (refusals === undefined ? '' : `（级联没做完：${refusals}）`),
        ...(refusals === undefined ? {} : { cascadeError: refusals }),
      };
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
