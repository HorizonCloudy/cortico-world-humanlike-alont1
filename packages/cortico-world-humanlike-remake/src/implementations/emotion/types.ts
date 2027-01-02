/**
 * 默认包 emotion 模块的数据模型、上限与场景预设（原 humanlike-emotion 家族包）。
 *
 * 八轴规格与衰减算法来自中立的共享层 implementations/axes.ts（默认包的 feeling 用同一份）：
 * 规格只有一张表，状态仍各存各的。每轴有基线与半衰期，超过基线的部分按半衰期消退；
 * 按人、按群的感受各自衰减。
 *
 * 情绪数据与 affinity（交情分）是两份档案：这里没有分数、档位或任何写 affinity 的入口。
 */
import type { ScopeAxes } from 'humanlike-playbook-schema';
import type { AxisKey, AxisMap } from '../axes.ts';

export {
  AXIS_BY_KEY,
  AXIS_KEYS,
  AXIS_SPECS as EMOTION_AXES,
  type AxisEntry,
  type AxisKey,
  type AxisMap,
  type AxisSpec,
} from '../axes.ts';

/* ── 档案 ──────────────────────────────────────────────────────── */

export const EMOTION_STATE_NAME = 'index';
/** 档案版本：形状不兼容时整档丢弃并说明原因，不静默清空。 */
export const EMOTION_STATE_VERSION = 1;

/** 情绪记忆保留期（天）：超期在写入与删除时清理，读路径只过滤。 */
export const EMOTION_RETENTION_DAYS = 180;
/** 情绪记忆条数上限：超过按时间淘汰最老的。 */
export const EMOTION_MEMORY_CAP = 2000;
/** 按人/按群感受的条目上限。 */
export const EMOTION_PERSON_CAP = 500;
/** 墓碑上限：只留标识与时间。 */
export const EMOTION_TOMBSTONE_CAP = 1000;
/** 调节日志上限。 */
export const EMOTION_REGULATION_CAP = 50;

/** 一条情绪记忆里触发原因的字符上限。 */
export const EMOTION_WHY_MAX = 120;
/** 依据（证据）的字符上限。 */
export const EMOTION_EVIDENCE_MAX = 120;

/** 当轮附注的默认预算与夹取范围（字）。 */
export const EMOTION_DEFAULT_BUDGET = 320;
export const EMOTION_MIN_BUDGET = 80;
export const EMOTION_MAX_BUDGET = 1200;

/** 回捞的默认与最大条数。 */
export const EMOTION_RECALL_K = 5;
export const EMOTION_RECALL_MAX = 20;

/* ── 记录 ──────────────────────────────────────────────────────── */

/** 落盘文本的长度上限：读档清洗与写入端共用，不各写一个魔法数。 */
export const EMOTION_ID_MAX = 40;
export const EMOTION_CHANNEL_MAX = 128;
export const EMOTION_PERSON_ID_MAX = 128;
export const EMOTION_LABEL_MAX = 20;

/** 一条情绪记忆：事件当时八轴的快照 + 归因，可按人/群归档并检索。 */
export interface EmotionMemory {
  id: string;
  at: number;
  /** 谈话键：私聊 private:<人>，群聊 group:<群>，无法确定时是宿主会话键。 */
  channel: string;
  personId?: string;
  groupId?: string;
  /** 数据作用域的轴（位置/会话/主体），pack 由运行期补；旧档没有时按旧字段映射。 */
  scope?: ScopeAxes;
  /** 当时最明显的轴（中文标签）。 */
  label: string;
  /** 被拨动的轴与幅度。 */
  axis?: AxisKey;
  delta?: number;
  /** 事件后的八轴快照（只存明显偏离基线的轴）。 */
  axes: Partial<Record<AxisKey, number>>;
  why: string;
  who?: string;
  evidence?: string;
  /** 0~1：当时偏离基线的总量，用于检索排序。 */
  salience: number;
}

/** 对一个人的相处感受：会按半衰期自己淡下去，与 affinity 分数无关。 */
export interface PersonEmotion {
  id: string;
  /** 数据作用域的轴；旧档没有时按 personId 映射（private:<人> + subject）。 */
  scope?: ScopeAxes;
  /** 最后一次拨动时刻。 */
  at: number;
  samples: number;
  axes: AxisMap;
  lastWhy?: string;
}

export interface EmotionTombstone {
  id: string;
  at: number;
  personId?: string;
  groupId?: string;
  channel?: string;
  /** 与记忆同口径的作用域轴：只用于按作用域统计墓碑数（不是正文）。 */
  scope?: ScopeAxes;
}

export const REGULATION_STRATEGIES = [
  'none',
  'situation-selection',
  'attention-deployment',
  'cognitive-reappraisal',
  'expressive-suppression',
] as const;
export type RegulationStrategy = (typeof REGULATION_STRATEGIES)[number];

export const REGULATION_LABELS: Readonly<Record<RegulationStrategy, string>> = {
  none: '不调节',
  'situation-selection': '情境选择',
  'attention-deployment': '注意分配',
  'cognitive-reappraisal': '认知重评',
  'expressive-suppression': '表达抑制',
};

/** 一次调节选择：策略、强度，以及只描述她自己表达的一句话。 */
export interface Regulation {
  readonly strategy: RegulationStrategy;
  readonly label: string;
  readonly intensity: number;
  /** 进提示词的一句状态描述，不是表演指令，也不评价别人。 */
  readonly line: string;
}

export interface RegulationLogEntry {
  at: number;
  strategy: RegulationStrategy;
  intensity: number;
}

/** 整个模块的档案：一个文件、原子整档替换。 */
export interface EmotionData {
  version: typeof EMOTION_STATE_VERSION;
  nextId: number;
  /** 她自己的总体八轴。 */
  self: AxisMap;
  /** 按人存的相处感受（键是稳定人物 id）。 */
  people: Record<string, PersonEmotion>;
  /** 按人/群归档的情绪记忆。 */
  memories: EmotionMemory[];
  tombstones: EmotionTombstone[];
  /** 最近几次调节策略（只用于 now/面板回看，不参与检索）。 */
  regulationLog: RegulationLogEntry[];
}
