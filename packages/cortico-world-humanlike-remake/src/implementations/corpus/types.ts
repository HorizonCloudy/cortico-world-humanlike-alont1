/**
 * 默认包 corpus 模块的数据形状、上限与来源类型（原 humanlike-corpus 家族包）。
 *
 * 原文只存在本模块的状态档里
 * （<dataDir>/humanlike-remake/state/humanlike-default/corpus/index.json；旧键 humanlike-corpus/corpus 由壳兜底），
 * 绝不写进安装目录（packageDir）；统计只返回派生值，召回只返回片段。
 * 语料是用户显式导入的资料库：召回对同包共享，但每条来源记着导入者的
 * 会话/人物，导出与删除只作用于自己导入的部分（见 store.ts）。
 */
import { DAY_MS } from '../shared.ts';

export const CORPUS_STATE_NAME = 'index';
/** 2：段落字段改名（docs → paragraphs）；旧版本整档保留、拒绝写入，见 store.ts。 */
export const CORPUS_STATE_VERSION = 2;

/** 单次导入的文本上限（字节与字符同口径：UTF-8 后长度的保守上限）。四种导入源统一执行。 */
export const MAX_IMPORT_BYTES = 512 * 1024;
/** 整个语料库的字符上限：超过就拒绝新导入，绝不静默丢旧语料。 */
export const MAX_TOTAL_CHARS = 2_000_000;
/** 来源与段落的上限：同样只拒绝新导入。 */
export const MAX_SOURCES = 200;
export const MAX_DOCS = 4000;
/** 一个段落最多多少字：召回与统计都以段落为单位。 */
export const MAX_PARAGRAPH_CHARS = 600;
/** 回执里每条片段的最大长度。 */
export const SNIPPET_MAX = 160;
/** 召回默认条数与上限。 */
export const RECALL_K = 3;
export const RECALL_MAX = 8;
/**
 * 当轮附注最多扫多少段（从最新的开始）：附注每轮都跑，不能随语料库无限变慢。
 * 显式调用 corpus_recall 时扫全库。超出的旧段落仍可被工具召回。
 */
export const RECALL_SCAN_DOCS = 500;
/** 联网：一次调用最多等这么久；超时即失败，不重试。 */
export const FETCH_TIMEOUT_MS = 8_000;
/** 重定向最多跟几跳；每一跳都重新过地址守卫。 */
export const MAX_REDIRECTS = 3;
/** 网址响应的字节上限：超过就丢弃，不把整个页面读进上下文。 */
export const FETCH_MAX_BYTES = 512 * 1024;
/** 墓碑上限：只留来源标识与时间，不留正文。 */
export const TOMBSTONE_CAP = 50;
/** 梗词默认条数与上限。 */
export const TERMS_LIMIT = 20;
export const TERMS_MAX = 50;

/** 来源标签、展示来源与段落标题的长度上限：信封字段再长也不放大进每一段。 */
export const SOURCE_LABEL_MAX = 60;
export const SOURCE_ORIGIN_MAX = 120;
export const PARAGRAPH_TITLE_MAX = 80;

export const SOURCE_KINDS = ['local', 'url', 'paste', 'ffa'] as const;
export type CorpusSourceKind = (typeof SOURCE_KINDS)[number];

/**
 * 导入者的身份：谈话键 + 可确定的发言人。
 * 谈话键由发送者键派生（群 `group:<id>`、私聊 `private:<人>`），
 * 没有发送者键时退回宿主会话键。person 只在当轮发言人唯一时才有。
 */
export interface CorpusOwner {
  readonly conversation: string;
  readonly person?: string;
}

/** 一个导入来源：只有元信息与统计，原文在 CorpusParagraph 里。 */
export interface CorpusSource {
  readonly id: string;
  readonly kind: CorpusSourceKind;
  readonly label: string;
  /** 展示用来源：文件名、脱敏网址（主机 + 路径，不含查询串）、「粘贴」或 FFA 标识。 */
  readonly origin: string;
  /** 文件扩展名或内容类型推出的格式标签，只作展示，不参与解析。 */
  readonly format: string;
  readonly importedAt: number;
  readonly bytes: number;
  readonly chars: number;
  readonly paragraphs: number;
  /** 导入者；旧档或面板预置的来源可能没有。没有的记录不参与工具侧的导出/删除。 */
  readonly owner?: CorpusOwner;
  /**
   * 数据作用域的轴（位置/会话/主体），pack 由运行期补。
   * 旧档没有时按 owner 映射（就地加标签，不改写 owner）。
   */
  readonly scope?: import('humanlike-playbook-schema').ScopeAxes;
}

/** 一个段落：导入时按段落/句末切好，不重叠，统计不会重复计数。 */
export interface CorpusParagraph {
  readonly id: string;
  readonly sourceId: string;
  readonly title: string;
  readonly text: string;
  readonly at: number;
  readonly chars: number;
}

/**
 * 删除后的墓碑：只留时间与被删段数，不留正文。
 * 判别联合：按来源删除留 sourceId，整库清空留 all。
 */
export type CorpusTombstone =
  | {
      readonly kind: 'source';
      readonly at: number;
      readonly sourceId: string;
      readonly paragraphs: number;
    }
  | { readonly kind: 'all'; readonly at: number; readonly paragraphs: number };

export interface CorpusData {
  readonly version: typeof CORPUS_STATE_VERSION;
  /** 下一个来源/段落的序号；删除后不回退，id 不会被复用。 */
  nextSource: number;
  nextParagraph: number;
  sources: CorpusSource[];
  paragraphs: CorpusParagraph[];
  tombstones: CorpusTombstone[];
}

export function emptyCorpusData(): CorpusData {
  return {
    version: CORPUS_STATE_VERSION,
    nextSource: 1,
    nextParagraph: 1,
    sources: [],
    paragraphs: [],
    tombstones: [],
  };
}

/**
 * 保留期判定的一对参数：截止时间与「此刻」总是结伴出现，
 * 不再让每个调用点各自传 (data, now, retentionDays) 三个参数。
 */
export interface RetentionWindow {
  readonly now: number;
  readonly retentionDays: number;
}

export function retentionWindow(now: number, retentionDays: number): RetentionWindow {
  return { now, retentionDays };
}

/** 保留期截止点：早于它的来源、段落与墓碑都算超期。 */
export function cutoffOf(window: RetentionWindow): number {
  return window.now - window.retentionDays * DAY_MS;
}

/** 一次导入的输入：来源元信息、实际文本与导入者。 */
export interface CorpusImportInput {
  readonly kind: CorpusSourceKind;
  readonly label: string;
  readonly origin: string;
  readonly format: string;
  readonly bytes: number;
  readonly text: string;
  readonly at: number;
  readonly owner: CorpusOwner;
}

/* ── 来源/段落 id ────────────────────────────────────────────── */

/** 来源 id：`s<序号>`。创建与解析都走这一对函数，格式只在这里一处。 */
export function sourceIdOf(sequence: number): string {
  return `s${sequence}`;
}

/** 段落 id：`d<序号>`（历史前缀，保留以免旧档与回执里的 id 变化）。 */
export function paragraphIdOf(sequence: number): string {
  return `d${sequence}`;
}

/** 从 id 取回序号；格式不符或不是正安全整数时返回 undefined。 */
export function sequenceOf(id: string, prefix: 's' | 'd'): number | undefined {
  if (!id.startsWith(prefix)) return undefined;
  const rest = id.slice(prefix.length);
  if (!/^\d+$/.test(rest)) return undefined;
  const sequence = Number.parseInt(rest, 10);
  return Number.isSafeInteger(sequence) && sequence > 0 ? sequence : undefined;
}
