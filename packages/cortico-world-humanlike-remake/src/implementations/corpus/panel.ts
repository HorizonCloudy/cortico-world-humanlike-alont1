/**
 * 语料维护面板 RPC：状态、来源列表、场景/保留期/预算设置与保留期维护。
 *
 * 约定（与记忆/社交/情绪面板一致）：
 * - 读方法失败直接抛错；写方法成功后返回结果对象，参数不合法抛错，不假装成功。
 * - 参数逐项校验类型与范围，未知字段拒绝，不静默忽略。
 * - 写方法先过 env.assertWritable()（写权不在本世界时抛错）。
 * - 面板不联网、不调模型。
 * - 面板是档案主人的界面，能看到全库；工具侧的导出/删除仍按导入者限定。
 */
import type { PanelPort } from '../../registry.ts';
import type { ImplementationState } from '../../state.ts';
import { intArg, noArgs } from '../panel-args.ts';
import { SCENE_NAMES, sceneOf, type SceneName } from '../shared.ts';
import {
  CORPUS_BUDGET_MAX,
  CORPUS_BUDGET_MIN,
  CORPUS_RETENTION_MAX,
  CORPUS_RETENTION_MIN,
  budgetOf,
  retentionOf,
  sharedOf,
  type CorpusPanelKey,
} from './settings.ts';
import {
  CORPUS_STATE_NAME,
  retentionWindow,
  type CorpusData,
} from './types.ts';
import {
  pruneTo,
  prunedAnything,
  readCorpusArchive,
  sweepRetention,
  totalCharsOf,
} from './store.ts';

/** 面板 id；world.ts 的 webUi 声明与 webui/client.js 共用。 */
export const CORPUS_PANEL = 'corpus';
export const CORPUS_PANEL_FACTS = { llm: 'off', network: 'off' } as const;

export interface CorpusPanelEnvironment {
  readonly state: ImplementationState;
  readonly now: () => number;
  /** 写权不在本世界时抛错。 */
  readonly assertWritable: () => void;
  /** 壳自己的面板值（只读）。 */
  readonly panel: PanelPort<CorpusPanelKey>;
  /** 写面板值（由壳落到 settings.json 的 panel 段）。 */
  readonly setPanel: (key: CorpusPanelKey, value: unknown) => void;
  /** 当前包/模块信息，只用于状态显示。 */
  readonly pack: () => { id: string; version: string; moduleId: string; mounted: boolean } | null;
}

interface Method {
  readonly write: boolean;
  run(env: CorpusPanelEnvironment, args: unknown[]): unknown;
}

function archiveOf(env: CorpusPanelEnvironment): ReturnType<typeof readCorpusArchive> {
  return readCorpusArchive(env.state.read(CORPUS_STATE_NAME));
}

function readData(env: CorpusPanelEnvironment): CorpusData {
  const archive = archiveOf(env);
  if (archive.discarded !== undefined) {
    throw new Error(`语料档案不可用（${archive.discarded}）：已保留原档，面板拒绝读写。`);
  }
  return archive.data;
}

function writeData(env: CorpusPanelEnvironment, data: CorpusData): void {
  env.assertWritable();
  env.state.write(CORPUS_STATE_NAME, data);
}

function sceneArg(value: unknown): SceneName {
  const scene = SCENE_NAMES.find((name) => name === value);
  if (scene === undefined) {
    throw new Error(`未知场景预设：${JSON.stringify(value)}（可用：${SCENE_NAMES.join('、')}）`);
  }
  return scene;
}

const METHODS: Readonly<Record<string, Method>> = {
  snapshot: {
    write: false,
    run: (env, args) => {
      noArgs(args, 'snapshot');
      const archive = archiveOf(env);
      const panel = {
        scene: sceneOf(env.panel('corpus.scene')),
        scenes: [...SCENE_NAMES],
        retentionDays: retentionOf(env.panel),
        budgetChars: budgetOf(env.panel),
        shared: sharedOf(env.panel),
      };
      if (archive.discarded !== undefined) {
        return {
          pack: env.pack(),
          ...panel,
          facts: CORPUS_PANEL_FACTS,
          discarded: archive.discarded,
          counts: { sources: 0, paragraphs: 0, tombstones: 0, chars: 0, expired: 0 },
          sources: [],
        };
      }
      const window = retentionWindow(env.now(), retentionOf(env.panel));
      const { data, removed } = pruneTo(archive.data, window);
      return {
        pack: env.pack(),
        ...panel,
        facts: CORPUS_PANEL_FACTS,
        counts: {
          sources: data.sources.length,
          paragraphs: data.paragraphs.length,
          tombstones: data.tombstones.length,
          chars: totalCharsOf(data),
          expired: removed.sources + removed.paragraphs,
        },
        sources: [...data.sources]
          .sort((a, b) => b.importedAt - a.importedAt)
          .slice(0, 50)
          .map((source) => ({
            id: source.id,
            kind: source.kind,
            label: source.label,
            origin: source.origin,
            at: source.importedAt,
            paragraphs: source.paragraphs,
            chars: source.chars,
            owner: source.owner === undefined ? null : source.owner.conversation,
          })),
      };
    },
  },
  setScene: {
    write: true,
    run: (env, args) => {
      const scene = sceneArg(args[0]);
      env.assertWritable();
      env.setPanel('corpus.scene', scene);
      return { scene, saved: true, text: `场景预设已保存：${scene}` };
    },
  },
  setRetention: {
    write: true,
    run: (env, args) => {
      const days = intArg(args[0], 'days', CORPUS_RETENTION_MIN, CORPUS_RETENTION_MAX);
      env.assertWritable();
      env.setPanel('corpus.retentionDays', days);
      return { days, saved: true, text: `保留期已保存：${days} 天` };
    },
  },
  setBudget: {
    write: true,
    run: (env, args) => {
      const chars = intArg(args[0], 'chars', CORPUS_BUDGET_MIN, CORPUS_BUDGET_MAX);
      env.assertWritable();
      env.setPanel('corpus.promptBudget', chars);
      return { chars, saved: true, text: `注入预算已保存：${chars} 字` };
    },
  },
  /**
   * 同包共享开关：默认关（按导入者隔离）。
   * 打开只共享不带主体的包级/群级语料，绝不放宽导出与删除；私聊位置永远按人。
   */
  setShared: {
    write: true,
    run: (env, args) => {
      if (typeof args[0] !== 'boolean') throw new Error('setShared 需要布尔值');
      env.assertWritable();
      env.setPanel('corpus.shared', args[0]);
      return {
        shared: args[0],
        saved: true,
        text: args[0]
          ? '同包共享已打开：只共享不带主体的包级/群级语料；导出与删除仍按导入者限定。'
          : '同包共享已关闭：语料按导入者隔离。',
      };
    },
  },
  maintain: {
    write: true,
    run: (env, args) => {
      noArgs(args, 'maintain');
      const data = readData(env);
      const removed = sweepRetention(data, retentionWindow(env.now(), retentionOf(env.panel)));
      if (prunedAnything(removed)) writeData(env, data);
      return {
        removed,
        text:
          `维护完成：清理来源 ${removed.sources}、段落 ${removed.paragraphs}、墓碑 ${removed.tombstones}。` +
          (prunedAnything(removed) ? '' : '没有超期数据。'),
      };
    },
  },
};

export function invokeCorpusPanel(env: CorpusPanelEnvironment, method: string, args: unknown[]): unknown {
  const entry = METHODS[method];
  if (entry === undefined) throw new Error(`未知的语料面板方法：${method}`);
  return entry.run(env, args);
}

/** 面板方法表：测试用它断言每个方法都存在，不另抄一份名单。 */
export function corpusPanelMethods(): string[] {
  return Object.keys(METHODS).sort();
}
