/**
 * 社交维护面板 RPC：状态、人物、审核队列、词典、场景预设、隐私与删除/导出。
 *
 * 约定（与记忆/授权面板一致）：
 * - 读方法失败直接抛错；写方法成功后返回结果对象，参数不合法抛错，不假装成功。
 * - 参数逐项校验类型与范围，未知字段拒绝，不静默忽略。
 * - 写方法先过 env.assertWritable()（写权不在本世界时抛错）。
 * - 面板不联网、不调模型；检索只用本地计数。
 * - 面板是档案主人的界面，不受当轮发言人作用域限制；按人删除/导出仍只处理一个明确的人。
 */
import type { PanelPort } from '../../registry.ts';
import type { ImplementationState } from '../../state.ts';
import { deletionRefusals, type DataPlanePort } from '../../data-plane.ts';
import { buildScopeExportManifest, type ScopeDescriptor } from 'humanlike-playbook-schema';
import { isRecord } from '../../util.ts';
import { managementScopeOf } from '../../scope.ts';
import { groupDataScopeOf, personDataScopeOf } from './scope.ts';
import { enumArg, intArg, noArgs, textArg } from '../panel-args.ts';
import { refreshGroupSummary } from './group.ts';
import { summarizePerson } from './analyze.ts';
import { redactSocialText } from './text.ts';
import { clampBudget, budgetOf } from './note.ts';
import { clampRetentionDays } from './limits.ts';
import { approveReview, byCountThenConfidence, byReviewPriority, rejectReview, reviewCounts } from './review.ts';
import { sceneOf } from '../shared.ts';
import {
  LEX_STATUSES,
  REVIEW_STATUSES,
  SOCIAL_MAX_BUDGET,
  SOCIAL_MAX_RETENTION_DAYS,
  SOCIAL_MAX_ROLE,
  SOCIAL_MAX_TABOO,
  SOCIAL_MEANING_MAX,
  SOCIAL_MIN_BUDGET,
  SOCIAL_MIN_RETENTION_DAYS,
  SOCIAL_STATE_NAME,
  SCENE_NAMES,
  type LexEntry,
  type ReviewItem,
  type SceneName,
  type SocialData,
} from './types.ts';
import {
  clearAll,
  deletePerson,
  exportPerson,
  pruneCaps,
  readSocialArchive,
  sweepRetention,
} from './store.ts';

/** 面板 id；world.ts 的 webUi 声明与 webui/client.js 共用。 */
export const SOCIAL_PANEL = 'social';

/**
 * 面板自己管理的偏好键：setPanel 只接受这几个，不再用裸字符串。
 * 模块开关（social.enabled）不在这里：它属于 modules 段，必须走 setModule。
 */
export const SOCIAL_PANEL_KEYS = [
  'social.scene',
  'social.optOut',
  'social.retentionDays',
  'social.promptBudget',
] as const;
export type SocialPanelKey = (typeof SOCIAL_PANEL_KEYS)[number];
export const SOCIAL_MODULE_SWITCH_KEY = 'social.enabled';

/** 面板展示的后端事实：默认零模型、零联网、审核必过。 */
export const SOCIAL_PANEL_FACTS = {
  llm: 'off',
  network: 'off',
  reviewRequired: true,
} as const;

export interface SocialPanelEnvironment {
  readonly state: ImplementationState;
  readonly now: () => number;
  /** 写权不在本世界时抛错。 */
  readonly assertWritable: () => void;
  /** 壳自己的面板值（只读）。 */
  readonly panel: PanelPort<SocialPanelKey>;
  /** 写面板值（由壳落到 settings.json 的 panel 段）；模块开关键一律拒绝。 */
  readonly setPanel: (key: SocialPanelKey, value: unknown) => void;
  /** 当前包/模块信息，只用于状态显示；没有挂载时返回 null。 */
  readonly pack: () => { id: string; version: string; moduleId: string; mounted: boolean } | null;
  /** 数据面端口（管理面）：删除要记墓碑并级联脱敏，缺省时只做档案删除。 */
  readonly dataPlane?: (request: ScopeDescriptor) => DataPlanePort;
}

/**
 * 面板删除后的级联：档案已落盘，再记墓碑并脱敏回执/主动联系历史。
 * 与 social_forget 同一条路：没有端口时不假装做过，失败与拒绝都交回回执。
 */
function cascadePanel(
  env: SocialPanelEnvironment,
  records: readonly { id: string; text: string; scope: ScopeDescriptor }[],
  extra: { readonly person?: string },
): string | undefined {
  if (env.dataPlane === undefined || records.length === 0) return undefined;
  const request = managementScopeOf(env.pack()?.id ?? 'social', undefined);
  try {
    return deletionRefusals(env.dataPlane(request).deletion?.onDelete({ records, scope: request, ...extra }));
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const cascadeNote = (refusals: string | undefined): string =>
  refusals === undefined ? '' : `（级联没做完：${refusals}）`;

interface Method {
  readonly write: boolean;
  run(env: SocialPanelEnvironment, args: unknown[]): unknown;
}

/** 写面板值：模块开关只走模块段，写进 panel 段会被静默忽略。 */
function setPanelValue(env: SocialPanelEnvironment, key: SocialPanelKey, value: unknown): void {
  if ((key as string) === SOCIAL_MODULE_SWITCH_KEY) {
    throw new Error(`模块开关请走授权面板的 setModule：${key}`);
  }
  env.setPanel(key, value);
}

function readData(env: SocialPanelEnvironment): SocialData {
  const archive = readSocialArchive(env.state.read(SOCIAL_STATE_NAME));
  if (archive.discarded !== undefined) throw new Error(`社交档案不可用：${archive.discarded}`);
  return archive.data;
}

function writeData(env: SocialPanelEnvironment, data: SocialData): void {
  env.assertWritable();
  env.state.write(SOCIAL_STATE_NAME, data);
}

function sceneArg(value: unknown): SceneName {
  const scene = SCENE_NAMES.find((name) => name === value);
  if (scene === undefined) throw new Error(`未知场景预设：${JSON.stringify(value)}（可用：${SCENE_NAMES.join('、')}）`);
  return scene;
}

function budgetOfPanel(env: SocialPanelEnvironment): number {
  // 与附注同一个夹取函数：面板显示的就是实际生效的值。
  return budgetOf(clampBudget(env.panel('social.promptBudget')), 'default');
}

function retentionOfPanel(env: SocialPanelEnvironment): number {
  return clampRetentionDays(env.panel('social.retentionDays'));
}

function reviewView(item: ReviewItem): Record<string, unknown> {
  return {
    id: item.id,
    kind: item.kind,
    term: item.term,
    scope: item.scope,
    scopeId: item.scopeId,
    context: item.context,
    suggestion: item.suggestion,
    confidence: item.confidence,
    status: item.status,
    createdAt: item.createdAt,
  };
}

function lexView(entry: LexEntry): Record<string, unknown> {
  return {
    id: entry.id,
    term: entry.term,
    type: entry.type,
    scope: entry.scope,
    scopeId: entry.scopeId,
    meaning: entry.meaning,
    usage: entry.usage,
    origin: entry.origin,
    examples: entry.examples,
    firstSeen: entry.firstSeen,
    lastSeen: entry.lastSeen,
    count: entry.count,
    burst: entry.burst,
    confidence: entry.confidence,
    status: entry.status,
  };
}

const METHODS: Readonly<Record<string, Method>> = {
  snapshot: {
    write: false,
    run: (env, args) => {
      noArgs(args, 'snapshot');
      const data = readData(env);
      const counts = reviewCounts(data);
      return {
        pack: env.pack(),
        scene: sceneOf(env.panel('social.scene')),
        scenes: [...SCENE_NAMES],
        optOut: typeof env.panel('social.optOut') === 'string' ? env.panel('social.optOut') : '',
        retentionDays: retentionOfPanel(env),
        budgetChars: budgetOfPanel(env),
        facts: SOCIAL_PANEL_FACTS,
        counts: {
          people: Object.keys(data.people).length,
          groups: Object.keys(data.groups).length,
          topics: data.topics.length,
          lexicon: data.lexicon.length,
          approved: data.lexicon.filter((entry) => entry.status === 'approved').length,
          pending: counts['pending'] ?? 0,
          rejected: data.lexicon.filter((entry) => entry.status === 'rejected').length,
          tombstones: data.tombstones.length,
        },
        people: Object.values(data.people)
          .sort((a, b) => b.lastSeen - a.lastSeen)
          .slice(0, 20)
          .map((person) => ({
            id: person.id,
            name: person.displayNames[0] ?? person.id,
            messages: person.msgCount,
            summary: person.summary,
          })),
        pending: data.review
          .filter((item) => item.status === 'pending')
          .sort(byReviewPriority)
          .slice(0, 10)
          .map(reviewView),
      };
    },
  },
  people: {
    write: false,
    run: (env, args) => {
      const query = args[0] === undefined ? '' : textArg(args[0], 'query').toLowerCase();
      const data = readData(env);
      return Object.values(data.people)
        .filter(
          (person) =>
            query === '' ||
            `${person.id} ${person.displayNames.join(' ')} ${person.stance.role} ${person.topics
              .map((topic) => topic.label)
              .join(' ')}`
              .toLowerCase()
              .includes(query),
        )
        .sort((a, b) => b.lastSeen - a.lastSeen)
        .slice(0, 50)
        .map((person) => ({
          id: person.id,
          name: person.displayNames[0] ?? person.id,
          messages: person.msgCount,
          role: person.stance.role,
          summary: person.summary,
          confidence: person.confidence,
        }));
    },
  },
  review: {
    write: false,
    run: (env, args) => {
      const status = args[0] === undefined ? 'pending' : enumArg(args[0], REVIEW_STATUSES, '审核状态');
      const data = readData(env);
      return data.review.filter((item) => item.status === status).sort(byReviewPriority).slice(0, 100).map(reviewView);
    },
  },
  lexicon: {
    write: false,
    run: (env, args) => {
      const status = args[0] === undefined ? '' : enumArg(args[0], LEX_STATUSES, '词条状态', { allowEmpty: true });
      const data = readData(env);
      return data.lexicon
        .filter((entry) => status === '' || entry.status === status)
        .sort(byCountThenConfidence)
        .slice(0, 100)
        .map(lexView);
    },
  },
  exportPerson: {
    write: false,
    run: (env, args) => {
      const person = textArg(args[0], 'person');
      const bundle = exportPerson(readData(env), person);
      const pack = env.pack()?.id ?? 'social';
      const scope: ScopeDescriptor = { pack, subject: person };
      const sections = Object.entries(bundle).map(([name, value]) => ({
        name,
        count: Array.isArray(value)
          ? value.length
          : isRecord(value)
            ? Object.keys(value).length
            : value === null
              ? 0
              : 1,
      }));
      const manifest = buildScopeExportManifest({
        now: env.now(),
        operator: 'panel',
        operatorPack: pack,
        scope,
        sections: sections.map((section) => ({ ...section, scope })),
      });
      if (!manifest.ok) throw new Error(`导出被拒：${manifest.reason}`);
      env.dataPlane?.(scope).audit?.record({ scope, sections, confirmedPack: false });
      return { ...bundle, scope, manifest: manifest.manifest };
    },
  },
  stats: {
    write: false,
    run: (env, args) => {
      noArgs(args, 'stats');
      const data = readData(env);
      return {
        counts: {
          people: Object.keys(data.people).length,
          groups: Object.keys(data.groups).length,
          topics: data.topics.length,
          lexicon: data.lexicon.length,
          pending: data.review.filter((item) => item.status === 'pending').length,
          tombstones: data.tombstones.length,
        },
        lastSyncAt: data.lastSyncAt,
      };
    },
  },
  setScene: {
    write: true,
    run: (env, args) => {
      const scene = sceneArg(args[0]);
      env.assertWritable();
      setPanelValue(env, 'social.scene', scene);
      return { scene, saved: true, text: `场景预设已保存：${scene}` };
    },
  },
  setOptOut: {
    write: true,
    run: (env, args) => {
      if (typeof args[0] !== 'string') throw new Error('optOut 必须是字符串');
      const raw = args[0].trim().slice(0, 500);
      env.assertWritable();
      setPanelValue(env, 'social.optOut', raw);
      return { optOut: raw, saved: true, text: '黑名单已保存：命中的个人/群不再被分析。' };
    },
  },
  setRetention: {
    write: true,
    run: (env, args) => {
      const days = intArg(args[0], 'days', SOCIAL_MIN_RETENTION_DAYS, SOCIAL_MAX_RETENTION_DAYS);
      env.assertWritable();
      setPanelValue(env, 'social.retentionDays', days);
      return { days, saved: true, text: `保留期已保存：${days} 天` };
    },
  },
  setBudget: {
    write: true,
    run: (env, args) => {
      const chars = intArg(args[0], 'chars', SOCIAL_MIN_BUDGET, SOCIAL_MAX_BUDGET);
      env.assertWritable();
      setPanelValue(env, 'social.promptBudget', chars);
      return { chars, saved: true, text: `注入预算已保存：${chars} 字` };
    },
  },
  approve: {
    write: true,
    run: (env, args) => {
      const id = textArg(args[0], 'id');
      const meaning = args[1] === undefined ? '' : redactSocialText(textArg(args[1], 'meaning'));
      const data = readData(env);
      const entry = approveReview(data, id, meaning, env.now());
      if (entry === null) throw new Error(`没有找到待审候选 ${id}`);
      if (entry.scope === 'group') refreshGroupSummary(data, entry.scopeId);
      writeData(env, data);
      return { entry: lexView(entry), text: `已收录「${entry.term}」。` };
    },
  },
  reject: {
    write: true,
    run: (env, args) => {
      const id = textArg(args[0], 'id');
      const data = readData(env);
      if (!rejectReview(data, id, env.now())) throw new Error(`没有找到待审候选 ${id}`);
      writeData(env, data);
      return { id, rejected: true, text: `已拒绝 ${id}。` };
    },
  },
  setMeaning: {
    write: true,
    run: (env, args) => {
      const id = textArg(args[0], 'id');
      const meaning = textArg(args[1], 'meaning');
      const data = readData(env);
      const entry = data.lexicon.find((item) => item.id === id);
      if (entry === undefined) throw new Error(`没有找到词条 ${id}`);
      entry.meaning = redactSocialText(meaning).slice(0, SOCIAL_MEANING_MAX);
      entry.updatedAt = env.now();
      if (entry.scope === 'group') refreshGroupSummary(data, entry.scopeId);
      writeData(env, data);
      return { id, meaning: entry.meaning, text: '释义已保存。' };
    },
  },
  setRole: {
    write: true,
    run: (env, args) => {
      const person = textArg(args[0], 'person');
      const role = redactSocialText(textArg(args[1], 'role')).slice(0, SOCIAL_MAX_ROLE);
      const data = readData(env);
      const profile = data.people[person];
      if (profile === undefined) throw new Error(`没有这个人的画像：${person}`);
      profile.stance.role = role;
      writeData(env, data);
      return { person, role, text: `已把 ${person} 的关系记为「${role}」。` };
    },
  },
  setTaboo: {
    write: true,
    run: (env, args) => {
      const person = textArg(args[0], 'person');
      const raw = typeof args[1] === 'string' ? args[1] : '';
      const data = readData(env);
      const profile = data.people[person];
      if (profile === undefined) throw new Error(`没有这个人的画像：${person}`);
      profile.taboo = raw
        .split(/[|,，、]/)
        .map((item) => redactSocialText(item))
        .filter(Boolean)
        .slice(0, SOCIAL_MAX_TABOO);
      profile.summary = summarizePerson(profile);
      writeData(env, data);
      return { person, taboo: profile.taboo, text: '雷点已保存。' };
    },
  },
  deletePerson: {
    write: true,
    run: (env, args) => {
      const person = textArg(args[0], 'person');
      const data = readData(env);
      const pack = env.pack()?.id ?? 'social';
      const records = [
        {
          id: `person:${person}`,
          text: data.people[person]?.summary ?? '',
          scope: personDataScopeOf(person, pack),
        },
      ];
      const report = deletePerson(data, person, env.now());
      writeData(env, data);
      const refusals = cascadePanel(env, records, { person });
      return {
        person,
        report,
        text: `已删除 ${person} 的社交数据。${cascadeNote(refusals)}`,
        ...(refusals === undefined ? {} : { cascadeError: refusals }),
      };
    },
  },
  deleteAll: {
    write: true,
    run: (env, args) => {
      if (args[0] !== true) throw new Error('deleteAll 需要显式传 true');
      const data = readData(env);
      const pack = env.pack()?.id ?? 'social';
      const records = [
        ...Object.values(data.people).map((profile) => ({
          id: `person:${profile.id}`,
          text: profile.summary,
          scope: personDataScopeOf(profile.id, pack),
        })),
        ...Object.values(data.groups).map((profile) => ({
          id: `group:${profile.id}`,
          text: profile.summary,
          scope: groupDataScopeOf(profile.id, pack),
        })),
      ];
      clearAll(data);
      writeData(env, data);
      const refusals = cascadePanel(env, records, {});
      return {
        cleared: true,
        text: `社交档案已清空（文件保留为空档）。${cascadeNote(refusals)}`,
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
      pruneCaps(data);
      writeData(env, data);
      return { removed, text: `维护完成：${JSON.stringify(removed)}` };
    },
  },
};

export function invokeSocialPanel(env: SocialPanelEnvironment, method: string, args: unknown[]): unknown {
  const entry = METHODS[method];
  if (entry === undefined) throw new Error(`未知的社交面板方法：${method}`);
  return entry.run(env, args);
}

/** 面板方法表：测试用它断言每个方法都存在，不另抄一份名单。 */
export function socialPanelMethods(): string[] {
  return Object.keys(METHODS).sort();
}
