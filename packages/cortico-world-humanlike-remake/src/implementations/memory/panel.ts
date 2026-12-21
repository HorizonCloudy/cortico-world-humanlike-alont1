/**
 * 记忆维护面板 RPC：后端状态、语义搜索与过滤、结果操作、人物向量表、
 * 关系边列表、审核队列、维护（重建/压缩/导出/导入/清空）与设置镜像。
 *
 * 约定（与授权/主动联系面板一致）：
 * - 读方法失败直接抛错；写方法成功后返回结果对象，参数不合法抛错，不假装成功。
 * - 参数逐项校验类型与范围，未知字段拒绝，不静默忽略。
 * - 写方法先过 env.assertWritable()（写权不在本世界时抛错）。
 * - 面板不联网、不调模型；检索只用本地 hash 嵌入与关键词打分。
 * - 面板是档案主人的界面，不受当轮发言人作用域限制；按人导出/删除仍只处理一个明确的人。
 */
import type { ImplementationState } from '../../state.ts';
import { isRecord } from '../../util.ts';
import { deletionRefusals, type DataPlanePort } from '../../data-plane.ts';
import { managementScopeOf } from '../../scope.ts';
import { boolArg, intArg, noArgs, numberArg, textArg } from '../panel-args.ts';
import {
  buildScopeExportManifest,
  isValidScope,
  scopeLabel,
  type ScopeDescriptor,
} from 'humanlike-playbook-schema';
import { clipText, compareId, cosine, hashEmbed, memoryHash, normalizeImportance, redactMemoryText } from './embedding.ts';
import {
  MEMORY_HALF_LIFE_DAYS,
  MEMORY_MAX_RECORDS,
  MEMORY_MENTIONS_MAX,
  MEMORY_RETENTION_DAYS,
  MEMORY_STATE_NAME,
  MEMORY_SUMMARY_MAX,
  MEMORY_TEXT_MAX,
  compactMemory,
  deleteMemory,
  emptyMemoryData,
  readMemoryArchive,
  recordTime,
  sweepRetention,
  type MemoryData,
  type MemoryRecord,
  type ReviewStatus,
} from './store.ts';
import { REVIEW_STATUSES } from './store.ts';
import { driftHints, personMetaOf, rebuildDerived, topTermsOf } from './relations.ts';
import { decideReview, reviewCounts } from './review.ts';
import { MEMORY_MIN_SCORE, MEMORY_MMR_LAMBDA, MEMORY_TOP_K, retrieveMemory } from './retrieve.ts';
import { buildMemoryBundle, importMemoryBundle, type ImportMode } from './bundle.ts';
import { bundleSectionsInScope, recordScopeOf } from './scope.ts';

/** 面板 id；world.ts 的 webUi 声明与 webui/client.js 共用。 */
export const MEMORY_PANEL = 'memory';

/**
 * 面板展示的记忆事实：图片模式、审核与嵌入后端。
 * world 的状态镜像直接转发这一份，不在三处各写一遍字面量。
 */
export const MEMORY_PANEL_FACTS = {
  imageMode: 'hash+tags',
  reviewRequired: true,
  embedding: 'hash',
} as const;

export interface MemoryPanelEnvironment {
  readonly state: ImplementationState;
  readonly now: () => number;
  /** 写权不在本世界时抛错。 */
  readonly assertWritable: () => void;
  /** 设置镜像：壳自己的面板值与模块开关（只读）。 */
  readonly settings: () => Record<string, unknown>;
  /** 当前包/模块信息，只用于状态显示；没有挂载时返回 null。 */
  readonly pack: () => { id: string; version: string; moduleId: string; mounted: boolean } | null;
  /**
   * 数据面端口工厂：面板没有会话上下文，范围只来自显式参数。
   * 缺省时（直接单测面板）作用域相关的导出/删除预览不可用，方法明确报错。
   */
  readonly dataPlane?: (request: ScopeDescriptor) => DataPlanePort;
}

interface Method {
  readonly write: boolean;
  run(env: MemoryPanelEnvironment, args: unknown[]): unknown;
}

function requireData(env: MemoryPanelEnvironment): MemoryData {
  const archive = readMemoryArchive(env.state.read(MEMORY_STATE_NAME));
  if (archive.discarded !== undefined) throw new Error(`记忆档案不可用：${archive.discarded}`);
  return archive.data;
}

function save(env: MemoryPanelEnvironment, data: MemoryData): void {
  env.state.write(MEMORY_STATE_NAME, data);
}

/** 面板所属包：没有挂载包时（直接单测）用一个稳定占位，判定仍同一套。 */
function packIdOf(env: MemoryPanelEnvironment): string {
  return env.pack()?.id ?? 'memory';
}

/** 取数据面端口；面板没有端口时明确拒绝，不静默降级成更宽的导出。 */
function requirePlane(env: MemoryPanelEnvironment, request: ScopeDescriptor): DataPlanePort {
  if (env.dataPlane === undefined) throw new Error('面板没有数据面端口：无法判定作用域');
  return env.dataPlane(request);
}

/** 一条记录的墓碑比对目标：正文只用于 HMAC。 */
function targetOf(record: MemoryRecord, pack: string): { id: string; text: string; scope: ScopeDescriptor } {
  const scope = recordScopeOf(record, pack);
  return { id: record.id, text: record.text, scope };
}

interface DeleteSelector {
  readonly id?: string;
  readonly person?: string;
  readonly group?: string;
  readonly all?: boolean;
  readonly scope?: unknown;
}

/** 删除选择器：字段逐个校验，必须且只能给一个删除目标。 */
function selectorOf(value: unknown): DeleteSelector {
  if (value === undefined) throw new Error('删除预览需要一个选择器（id / person / group / all 之一）');
  if (!isRecord(value)) throw new Error('删除选择器必须是对象');
  const out: { id?: string; person?: string; group?: string; all?: boolean; scope?: unknown } = {};
  for (const key of Object.keys(value).sort()) {
    const item = value[key];
    switch (key) {
      case 'id':
        out.id = textArg(item, 'selector.id');
        break;
      case 'person':
        out.person = textArg(item, 'selector.person');
        break;
      case 'group':
        out.group = textArg(item, 'selector.group');
        break;
      case 'all':
        out.all = boolArg(item, 'selector.all');
        break;
      case 'scope':
        out.scope = item;
        break;
      default:
        throw new Error(`删除选择器不支持字段 ${key}`);
    }
  }
  const targets = [out.id !== undefined, out.person !== undefined, out.group !== undefined, out.all === true].filter(Boolean).length;
  if (targets !== 1) throw new Error('删除选择器必须且只能给 id / person / group / all 之一');
  return out;
}

/** 按选择器与请求范围找出可删的记录（与工具删除同一套判定）。 */
function recordsForDelete(
  data: MemoryData,
  request: ScopeDescriptor,
  selector: DeleteSelector,
  port: DataPlanePort,
  pack: string,
): MemoryRecord[] {
  const allowed = (record: MemoryRecord): boolean =>
    port.decide(request, recordScopeOf(record, pack), 'delete', {
      dataAt: recordTime(record),
      retentionDays: MEMORY_RETENTION_DAYS,
      tombstone: targetOf(record, pack),
    }).allowed;
  let candidates: MemoryRecord[];
  if (selector.id !== undefined) {
    candidates = data.records.filter((record) => record.id === selector.id);
  } else if (selector.person !== undefined) {
    candidates = data.records.filter((record) => record.personId === selector.person);
  } else if (selector.group !== undefined) {
    const canonical = selector.group.startsWith('group:')
      ? selector.group
      : `group:${selector.group}`;
    candidates = data.records.filter((record) => record.groupId === canonical);
  } else {
    candidates = [...data.records];
  }
  return candidates.filter(allowed);
}

function findRecord(data: MemoryData, id: string): MemoryRecord {
  const record = data.records.find((item) => item.id === id);
  if (record === undefined) throw new Error(`没有找到记忆 ${id}`);
  return record;
}

/* ── 搜索与过滤 ───────────────────────────────────────────────── */

interface SearchFilter {
  kind?: 'text' | 'image';
  person?: string;
  group?: string;
  since?: number;
  until?: number;
  minScore?: number;
  k?: number;
  pinned?: boolean;
}

function filterOf(value: unknown): SearchFilter {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error('search 的 filter 必须是对象');
  const out: SearchFilter = {};
  for (const key of Object.keys(value).sort()) {
    const item = value[key];
    switch (key) {
      case 'kind':
        if (item !== 'text' && item !== 'image') throw new Error('filter.kind 只能是 text 或 image');
        out.kind = item;
        break;
      case 'person':
        out.person = textArg(item, 'filter.person');
        break;
      case 'group':
        out.group = textArg(item, 'filter.group');
        break;
      case 'since':
        out.since = numberArg(item, 'filter.since', 0, Number.MAX_SAFE_INTEGER);
        break;
      case 'until':
        out.until = numberArg(item, 'filter.until', 0, Number.MAX_SAFE_INTEGER);
        break;
      case 'minScore':
        out.minScore = numberArg(item, 'filter.minScore', 0, 1);
        break;
      case 'k':
        out.k = intArg(item, 'filter.k', 1, 100);
        break;
      case 'pinned':
        out.pinned = boolArg(item, 'filter.pinned');
        break;
      default:
        throw new Error(`search 的 filter 不支持字段 ${key}`);
    }
  }
  return out;
}

const accepts = (record: MemoryRecord, filter: SearchFilter): boolean =>
  (filter.kind === undefined || record.kind === filter.kind) &&
  (filter.person === undefined || record.personId === filter.person) &&
  (filter.group === undefined || record.groupId === filter.group) &&
  (filter.since === undefined || record.at >= filter.since) &&
  (filter.until === undefined || record.at <= filter.until) &&
  (filter.pinned === undefined || (record.pinned === true) === filter.pinned);

interface HitView {
  id: string;
  kind: 'text' | 'image';
  summary: string;
  text: string;
  personId: string | null;
  groupId: string | null;
  at: number;
  importance: number;
  pinned: boolean;
  tags: string[];
  score: number;
}

const hitView = (record: MemoryRecord, score: number): HitView => ({
  id: record.id,
  kind: record.kind,
  summary: record.summary,
  text: clipText(record.text, 160),
  personId: record.personId ?? null,
  groupId: record.groupId ?? null,
  at: record.at,
  importance: record.importance,
  pinned: record.pinned === true,
  tags: record.media === undefined ? [] : [...record.media.tags],
  score: Math.round(score * 1000) / 1000,
});

/* ── 方法表 ───────────────────────────────────────────────────── */

const METHODS: Readonly<Record<string, Method>> = {
  status: {
    write: false,
    run: (env, args) => {
      noArgs(args, 'status');
      const data = requireData(env);
      const counts = reviewCounts(data);
      return {
        pack: env.pack(),
        backend: {
          modelId: data.modelId,
          dim: data.dim,
          embedding: 'hash（纯 JS，零依赖）',
          network: false,
          model: false,
        },
        counts: {
          records: data.records.length,
          images: data.records.filter((record) => record.kind === 'image').length,
          tombstones: data.tombstones.length,
          people: Object.keys(data.people).length,
          edges: Object.keys(data.edges).length,
          snapshots: data.snapshots.length,
          review: counts,
        },
        limits: {
          maxRecords: MEMORY_MAX_RECORDS,
          retentionDays: MEMORY_RETENTION_DAYS,
          halfLifeDays: MEMORY_HALF_LIFE_DAYS,
        },
        weeks: data.snapshots.slice(-4).map((snapshot) => snapshot.week),
        drift: driftHints(data, env.now(), 8),
        derivedAt: data.derivedAt ?? null,
        suppression:
          env.dataPlane?.(managementScopeOf(packIdOf(env), undefined))?.suppression?.status?.() ?? null,
        settings: env.settings(),
      };
    },
  },

  search: {
    write: false,
    run: (env, args) => {
      if (args.length < 1 || args.length > 2) throw new Error('search 接受 query 与可选 filter');
      if (typeof args[0] !== 'string') throw new Error('search 的 query 必须是字符串');
      const query = args[0].trim();
      const filter = filterOf(args[1]);
      const data = requireData(env);
      const k = filter.k ?? MEMORY_TOP_K;
      if (query === '') {
        return data.records
          .filter((record) => accepts(record, filter))
          .sort((a, b) => b.at - a.at || compareId(a.id, b.id))
          .slice(0, k)
          .map((record) => hitView(record, 0));
      }
      const hits = retrieveMemory(data, {
        query,
        queryVector: hashEmbed(query),
        k,
        minScore: filter.minScore ?? MEMORY_MIN_SCORE,
        halfLifeDays: MEMORY_HALF_LIFE_DAYS,
        mmrLambda: MEMORY_MMR_LAMBDA,
        now: env.now(),
        accept: (record) => accepts(record, filter),
      });
      return hits.map((hit) => hitView(hit.record, hit.score));
    },
  },

  get: {
    write: false,
    run: (env, args) => {
      const id = textArg(args.length === 1 ? args[0] : undefined, 'get 的 id');
      if (args.length !== 1) throw new Error('get 只接受一个参数（id）');
      const data = requireData(env);
      const record = findRecord(data, id);
      const { vector, ...rest } = record;
      return {
        ...rest,
        vectorDim: vector.length,
        // 只给可解释的元数据：384 维人物向量不出世界进程。
        personVector:
          record.personId === undefined || data.people[record.personId] === undefined
            ? null
            : personMetaOf(data.people[record.personId]!),
      };
    },
  },

  neighbors: {
    write: false,
    run: (env, args) => {
      if (args.length < 1 || args.length > 2) throw new Error('neighbors 接受 id 与可选 k');
      const id = textArg(args[0], 'neighbors 的 id');
      const k = args.length === 2 ? intArg(args[1], 'neighbors 的 k', 1, 20) : 5;
      const data = requireData(env);
      const record = findRecord(data, id);
      return data.records
        .filter((item) => item.id !== id)
        .map((item) => ({ id: item.id, score: Math.round(cosine(record.vector, item.vector) * 1000) / 1000, summary: item.summary }))
        .sort((a, b) => b.score - a.score || compareId(a.id, b.id))
        .slice(0, k);
    },
  },

  people: {
    write: false,
    run: (env, args) => {
      noArgs(args, 'people');
      const data = requireData(env);
      return Object.values(data.people)
        .sort((a, b) => b.sampleCount - a.sampleCount || compareId(a.personId, b.personId))
        .map((person) => ({
          // 元数据只有一份构造：计数、面名与 drift 不再在这里重写一遍。
          ...personMetaOf(person),
          topTerms: topTermsOf(data, person.personId, 5),
          weeks: data.snapshots
            .filter((snapshot) => snapshot.people[person.personId] !== undefined)
            .map((snapshot) => ({ week: snapshot.week, count: snapshot.people[person.personId]!.count })),
        }));
    },
  },

  edges: {
    write: false,
    run: (env, args) => {
      if (args.length > 1) throw new Error('edges 只接受一个可选 filter');
      const filter = args[0];
      if (filter !== undefined && !isRecord(filter)) throw new Error('edges 的 filter 必须是对象');
      let person: string | undefined;
      let kind: string | undefined;
      let minWeight = 0;
      if (isRecord(filter)) {
        // 与 search 的 filterOf 同一写法：按排序后的键逐个校验，未知字段直接拒绝。
        for (const key of Object.keys(filter).sort()) {
          const value = filter[key];
          switch (key) {
            case 'person':
              person = textArg(value, 'edges.filter.person');
              break;
            case 'kind':
              kind = textArg(value, 'edges.filter.kind');
              break;
            case 'minWeight':
              minWeight = numberArg(value, 'edges.filter.minWeight', 0, 1_000_000);
              break;
            default:
              throw new Error(`edges 的 filter 不支持字段 ${key}`);
          }
        }
      }
      const data = requireData(env);
      return Object.values(data.edges)
        .filter(
          (edge) =>
            (person === undefined || edge.a === person || edge.b === person) &&
            (kind === undefined || edge.kinds.some((item) => item === kind)) &&
            edge.weight >= minWeight,
        )
        .sort((a, b) => b.weight - a.weight || compareId(a.id, b.id))
        .map((edge) => ({
          id: edge.id,
          a: edge.a,
          b: edge.b,
          kinds: [...edge.kinds],
          weight: edge.weight,
          drift: edge.drift,
          firstAt: edge.firstAt,
          lastAt: edge.lastAt,
          evidenceCount: edge.evidence.length,
          weekly: { ...edge.weekly },
        }));
    },
  },

  review: {
    write: false,
    run: (env, args) => {
      if (args.length > 1) throw new Error('review 只接受一个可选 status');
      const status: ReviewStatus | undefined =
        args.length === 0 ? undefined : REVIEW_STATUSES.find((item) => item === args[0]);
      if (args.length === 1 && status === undefined) throw new Error('review 的 status 只能是 pending/approved/rejected');
      const data = requireData(env);
      return data.review
        .filter((candidate) => status === undefined || candidate.status === status)
        .sort((a, b) => {
          // 顺序只由 REVIEW_STATUSES 决定：pending → approved → rejected。
          const rank = (value: ReviewStatus): number => REVIEW_STATUSES.indexOf(value);
          return rank(a.status) - rank(b.status) || b.at - a.at || compareId(a.id, b.id);
        })
        .map((candidate) => ({ ...candidate, evidenceIds: [...candidate.evidenceIds] }));
    },
  },

  approve: {
    write: true,
    run: (env, args) => {
      const id = textArg(args.length === 1 ? args[0] : undefined, 'approve 的 id');
      if (args.length !== 1) throw new Error('approve 只接受一个参数（id）');
      const data = requireData(env);
      const candidate = decideReview(data, id, 'approved', env.now());
      save(env, data);
      return { ...candidate };
    },
  },

  reject: {
    write: true,
    run: (env, args) => {
      const id = textArg(args.length === 1 ? args[0] : undefined, 'reject 的 id');
      if (args.length !== 1) throw new Error('reject 只接受一个参数（id）');
      const data = requireData(env);
      const candidate = decideReview(data, id, 'rejected', env.now());
      save(env, data);
      return { ...candidate };
    },
  },

  pin: {
    write: true,
    run: (env, args) => {
      if (args.length < 1 || args.length > 2) throw new Error('pin 接受 id 与可选 pinned');
      const id = textArg(args[0], 'pin 的 id');
      const pinned = args.length === 2 ? boolArg(args[1], 'pin 的 pinned') : true;
      const data = requireData(env);
      const record = findRecord(data, id);
      // false 是「没有这个字段」，不是字段值为 false：档案里不留假值。
      if (pinned) record.pinned = true;
      else delete record.pinned;
      save(env, data);
      return { id, pinned };
    },
  },

  edit: {
    write: true,
    run: (env, args) => {
      if (args.length !== 2) throw new Error('edit 接受 id 与 patch 两个参数');
      const id = textArg(args[0], 'edit 的 id');
      const patch = args[1];
      if (!isRecord(patch)) throw new Error('edit 的 patch 必须是对象');
      const keys = Object.keys(patch);
      if (keys.length === 0) throw new Error('edit 的 patch 至少要有一个字段');
      for (const key of keys) {
        if (key !== 'text' && key !== 'importance') throw new Error(`edit 的 patch 不支持字段 ${key}`);
      }
      const data = requireData(env);
      const record = findRecord(data, id);
      if (patch['text'] !== undefined) {
        const text = clipText(redactMemoryText(textArg(patch['text'], 'patch.text')), MEMORY_TEXT_MAX);
        if (text === '') throw new Error('patch.text 清洗后为空');
        record.text = text;
        record.summary = clipText(text, MEMORY_SUMMARY_MAX);
        record.vector = hashEmbed(text);
        if (record.kind !== 'image') record.hash = memoryHash(text);
      }
      if (patch['importance'] !== undefined) {
        record.importance = normalizeImportance(numberArg(patch['importance'], 'patch.importance', 0, 1));
      }
      record.editedAt = env.now();
      rebuildDerived(data, env.now());
      save(env, data);
      return { id, editedAt: record.editedAt };
    },
  },

  remove: {
    write: true,
    run: (env, args) => {
      if (args.length !== 1) throw new Error('remove 只接受一个参数（id）');
      const id = textArg(args[0], 'remove 的 id');
      const data = requireData(env);
      const record = findRecord(data, id);
      if (!deleteMemory(data, id, env.now())) throw new Error(`没有找到记忆 ${id}`);
      rebuildDerived(data, env.now());
      save(env, data);
      // 档案落盘之后再做墓碑与级联脱敏：级联失败不回滚删除。
      const pack = packIdOf(env);
      const request = managementScopeOf(pack, undefined);
      let cascadeError: string | undefined;
      try {
        const report = requirePlane(env, request).deletion?.onDelete({
          records: [{ id: record.id, text: record.text, scope: recordScopeOf(record, pack) }],
          scope: request,
        });
        cascadeError = deletionRefusals(report);
      } catch (error) {
        cascadeError = error instanceof Error ? error.message : String(error);
      }
      return { removed: id, ...(cascadeError === undefined ? {} : { cascadeError }) };
    },
  },

  merge: {
    write: true,
    run: (env, args) => {
      if (args.length !== 2) throw new Error('merge 接受 fromId 与 intoId 两个参数');
      const fromId = textArg(args[0], 'merge 的 fromId');
      const intoId = textArg(args[1], 'merge 的 intoId');
      if (fromId === intoId) throw new Error('merge 的两个 id 不能相同');
      const data = requireData(env);
      const source = findRecord(data, fromId);
      const target = findRecord(data, intoId);
      if (!target.text.includes(source.text)) {
        const combined = `${target.text} ${source.text}`;
        // 合并会删掉来源：装不下就先拒，两条都留在原处，不静默截掉来源正文。
        if (combined.length > MEMORY_TEXT_MAX) {
          throw new Error(
            `合并后正文 ${combined.length} 字符，超过上限 ${MEMORY_TEXT_MAX}：两条记忆都保留，请先精简其中一条`,
          );
        }
        target.text = combined;
      }
      if (source.pinned === true) target.pinned = true;
      if (target.kind === 'image' && source.media !== undefined && target.media !== undefined) {
        target.media = {
          ...target.media,
          tags: [...new Set([...target.media.tags, ...source.media.tags])].slice(0, 16),
        };
      }
      target.summary = clipText(target.text, MEMORY_SUMMARY_MAX);
      target.repeatCount += source.repeatCount + 1;
      target.lastRepeatAt = Math.max(target.lastRepeatAt, source.lastRepeatAt);
      target.importance = normalizeImportance(Math.max(target.importance, source.importance));
      if (source.mentions !== undefined) {
        target.mentions = [...new Set([...(target.mentions ?? []), ...source.mentions])]
          .sort()
          .slice(0, MEMORY_MENTIONS_MAX);
      }
      if (source.replyTo !== undefined) target.replyTo = source.replyTo;
      target.vector = hashEmbed(target.text);
      if (target.kind !== 'image') target.hash = memoryHash(target.text);
      target.editedAt = env.now();
      deleteMemory(data, fromId, env.now());
      rebuildDerived(data, env.now());
      save(env, data);
      // 合并删掉了来源：与 remove 同一条级联，记墓碑并脱敏回执/主动联系里的副本。
      const pack = packIdOf(env);
      const request = managementScopeOf(pack, undefined);
      let cascadeError: string | undefined;
      try {
        const report = requirePlane(env, request).deletion?.onDelete({
          records: [{ id: source.id, text: source.text, scope: recordScopeOf(source, pack) }],
          scope: request,
        });
        cascadeError = deletionRefusals(report);
      } catch (error) {
        cascadeError = error instanceof Error ? error.message : String(error);
      }
      return {
        into: intoId,
        mergedFrom: fromId,
        summary: target.summary,
        ...(cascadeError === undefined ? {} : { cascadeError }),
      };
    },
  },

  rebuild: {
    write: true,
    run: (env, args) => {
      noArgs(args, 'rebuild');
      const data = requireData(env);
      // 先按保留期清掉过期段，再重建：重建不会把过期数据算回来。
      const swept = sweepRetention(data, env.now());
      const report = rebuildDerived(data, env.now());
      save(env, data);
      return { ...report, swept, derivedAt: data.derivedAt ?? null };
    },
  },

  compact: {
    write: true,
    run: (env, args) => {
      noArgs(args, 'compact');
      const data = requireData(env);
      const dropped = compactMemory(data);
      save(env, data);
      return { dropped };
    },
  },

  export: {
    write: false,
    run: (env, args) => {
      if (args.length > 1) throw new Error('export 只接受一个可选参数（person 或选项对象）');
      const raw = args[0];
      let person: string | undefined;
      let scopeArg: unknown;
      let confirmPack = false;
      if (typeof raw === 'string') {
        person = textArg(raw, 'export 的 person');
      } else if (raw !== undefined) {
        if (!isRecord(raw)) throw new Error('export 的参数必须是 person 字符串或选项对象');
        for (const key of Object.keys(raw).sort()) {
          const item = raw[key];
          switch (key) {
            case 'person':
              person = textArg(item, 'export.person');
              break;
            case 'scope':
              scopeArg = item;
              break;
            case 'confirmPack':
              confirmPack = boolArg(item, 'export.confirmPack');
              break;
            default:
              throw new Error(`export 的选项不支持字段 ${key}`);
          }
        }
      }
      const pack = packIdOf(env);
      // 默认当前范围：面板没有会话，所谓「当前」就是显式参数；什么都没给时是包级。
      const request: ScopeDescriptor =
        scopeArg !== undefined
          ? managementScopeOf(pack, scopeArg)
          : person !== undefined
            ? { pack, subject: person }
            : { pack };
      if (!isValidScope(request, { plane: 'management' })) {
        throw new Error(`导出范围不合法：${scopeLabel(request)}`);
      }
      // person 是上限，不是扩权：范围已经限定到某人时，不能再导出别人。
      if (person !== undefined && request.subject !== undefined && person !== request.subject) {
        throw new Error(
          `导出被拒：当前范围的主体是 ${request.subject}，不能导出 ${person}（person 是上限，不自动扩权）。`,
        );
      }
      const packLevel =
        request.location === undefined && request.session === undefined && request.subject === undefined;
      if (packLevel && !confirmPack) {
        throw new Error('导出被拒：这是包级导出，请显式带 confirmPack: true 再导一次。');
      }
      const port = requirePlane(env, request);
      const data = requireData(env);
      const now = env.now();
      const recordAllowed = (record: MemoryRecord): boolean =>
        port.decide(request, recordScopeOf(record, pack), 'export', {
          dataAt: recordTime(record),
          retentionDays: MEMORY_RETENTION_DAYS,
          tombstone: targetOf(record, pack),
        }).allowed;
      const visible = (record: MemoryRecord): boolean =>
        (person === undefined || record.personId === person) && recordAllowed(record);
      const records = data.records
        .filter(visible)
        .sort((a, b) => a.at - b.at || compareId(a.id, b.id));
      // 派生段不得比来源宽：人物元数据按范围重算，关系边、审核候选与墓碑同范围裁。
      const derived = bundleSectionsInScope(
        data,
        pack,
        (dataScope) => port.decide(request, dataScope, 'export').allowed,
        recordAllowed,
        person,
      );
      const people = derived.people;
      const edges = derived.edges;
      const review = derived.review;
      const tombstones = derived.tombstones;
      const bundle = buildMemoryBundle(data, {
        now,
        ...(person === undefined ? {} : { person }),
        records,
        scope: request,
        people,
        edges,
        review,
        tombstones,
      });
      const sections = [
        { name: 'records', count: records.length },
        { name: 'people', count: people.length },
        { name: 'edges', count: edges.length },
        { name: 'review', count: review.length },
        { name: 'tombstones', count: tombstones.length },
      ];
      const manifest = buildScopeExportManifest({
        now,
        operator: request.subject ?? 'panel',
        operatorPack: pack,
        scope: request,
        sections: sections.map((section) => ({ ...section, scope: request })),
      });
      if (!manifest.ok) throw new Error(`导出被拒：${manifest.reason}`);
      port.audit?.record({
        scope: request,
        sections,
        confirmedPack: packLevel && confirmPack,
      });
      return { ...bundle, manifest: manifest.manifest };
    },
  },

  /** 删除预览：只算会命中多少条，不写任何东西。 */
  deletePreview: {
    write: false,
    run: (env, args) => {
      if (args.length > 1) throw new Error('deletePreview 只接受一个选择器');
      const selector = selectorOf(args[0]);
      const pack = packIdOf(env);
      const request = managementScopeOf(pack, selector.scope);
      if (!isValidScope(request, { plane: 'management' })) {
        throw new Error(`预览范围不合法：${scopeLabel(request)}`);
      }
      const port = requirePlane(env, request);
      const data = requireData(env);
      const records = recordsForDelete(data, request, selector, port, pack);
      const preview = port.deletion?.preview?.({
        records: records.map((record) => ({
          id: record.id,
          text: record.text,
          scope: recordScopeOf(record, pack),
        })),
        scope: request,
        ...(selector.person === undefined ? {} : { person: selector.person }),
        ...(selector.group === undefined ? {} : { group: selector.group }),
      }) ?? {
        tombstones: records.length,
        receipts: 0,
        proactiveQueue: 0,
        proactiveHistory: 0,
      };
      return {
        scope: request,
        scopeLabel: scopeLabel(request),
        recordIds: records.map((record) => record.id),
        preview,
      };
    },
  },

  /** 抑制表状态：只读，条数与密钥来源，不含范围明文。 */
  suppression: {
    write: false,
    run: (env, args) => {
      noArgs(args, 'suppression');
      const pack = packIdOf(env);
      return requirePlane(env, { pack }).suppression?.status?.() ?? null;
    },
  },

  /** 导出审计：谁、何时、按什么范围导出过什么（不含正文）。 */
  exportAudit: {
    write: false,
    run: (env, args) => {
      if (args.length > 1) throw new Error('exportAudit 只接受一个可选 limit');
      const limit = args.length === 0 ? 20 : intArg(args[0], 'exportAudit 的 limit', 1, 200);
      const pack = packIdOf(env);
      return requirePlane(env, { pack }).audit?.recent?.(limit) ?? [];
    },
  },

  import: {
    write: true,
    run: (env, args) => {
      if (args.length < 1 || args.length > 2) throw new Error('import 接受 bundle 与可选 mode');
      const bundle = args[0];
      const mode = args.length === 2 ? args[1] : 'merge';
      if (mode !== 'merge' && mode !== 'replace') throw new Error('import 的 mode 只能是 merge 或 replace');
      const data = requireData(env);
      const pack = packIdOf(env);
      const port = env.dataPlane?.(managementScopeOf(pack, undefined));
      // 校验、清洗、记录上限、恢复闸与派生重建都在 bundle.ts：面板只负责拿档案与落盘。
      const report = importMemoryBundle(data, bundle, mode as ImportMode, env.now(), {
        pack,
        ...(port?.suppression === undefined ? {} : { suppression: port.suppression }),
      });
      save(env, data);
      return report;
    },
  },

  clear: {
    write: true,
    run: (env, args) => {
      if (args.length !== 1) throw new Error('clear 只接受一个参数（target）');
      const target = textArg(args[0], 'clear 的 target');
      if (!['records', 'relations', 'review', 'all'].includes(target)) {
        throw new Error('clear 的 target 只能是 records / relations / review / all');
      }
      const data = requireData(env);
      const before = {
        records: data.records.length,
        tombstones: data.tombstones.length,
        people: Object.keys(data.people).length,
        edges: Object.keys(data.edges).length,
        review: data.review.length,
      };
      // 清记录前先留一份要级联的记录（正文只在级联里用于 HMAC/匹配）。
      const doomed = target === 'records' || target === 'all' ? [...data.records] : [];
      if (target === 'all') {
        // 整体清空是一个分支：不再先分项清、再整体清（那会重复做同一件事）。
        const fresh = emptyMemoryData();
        fresh.modelId = data.modelId;
        fresh.dim = data.dim;
        data.records = fresh.records;
        data.tombstones = fresh.tombstones;
        data.people = fresh.people;
        data.edges = fresh.edges;
        data.snapshots = fresh.snapshots;
        data.review = fresh.review;
        data.nextId = 1;
        data.nextReviewId = 1;
      } else if (target === 'records') {
        // 硬清空：用户明确要求维护清空；正文、墓碑与引用它们的审核候选一起消失。
        const ids = new Set(data.records.map((record) => record.id));
        data.records = [];
        data.tombstones = [];
        data.review = data.review.filter((candidate) => !candidate.evidenceIds.some((id) => ids.has(id)));
      } else if (target === 'relations') {
        data.people = {};
        data.edges = {};
        data.snapshots = [];
      } else {
        data.review = [];
      }
      // 只有清记录需要立刻重建（派生索引不能指向已删记录）。
      // 清关系/审核/全部时重建会把刚清掉的段又算回来，等于按钮没生效。
      if (target === 'records') rebuildDerived(data, env.now());
      save(env, data);
      // 档案已落盘，再做墓碑与级联脱敏；失败只报告，不回滚。
      const pack = packIdOf(env);
      const request = managementScopeOf(pack, undefined);
      let cascadeError: string | undefined;
      if (doomed.length > 0) {
        try {
          const report = requirePlane(env, request).deletion?.onDelete({
            records: doomed.map((record) => ({
              id: record.id,
              text: record.text,
              scope: recordScopeOf(record, pack),
            })),
            scope: request,
          });
          cascadeError = deletionRefusals(report);
        } catch (error) {
          cascadeError = error instanceof Error ? error.message : String(error);
        }
      }
      return { cleared: target, before, ...(cascadeError === undefined ? {} : { cascadeError }) };
    },
  },
};

/** 面板方法表：测试与装订台转发允许表用它断言每个方法都存在，不另抄一份名单。 */
export function memoryPanelMethods(): string[] {
  return Object.keys(METHODS).sort();
}

export function invokeMemoryPanel(
  env: MemoryPanelEnvironment,
  method: string,
  args: unknown[],
): unknown {
  const entry = METHODS[method];
  if (entry === undefined) throw new Error(`未知的记忆面板方法：${method}`);
  if (entry.write) env.assertWritable();
  return entry.run(env, args);
}
