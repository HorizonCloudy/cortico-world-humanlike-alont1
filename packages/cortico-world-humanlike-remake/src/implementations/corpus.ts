/**
 * 家族包 humanlike-corpus 的实现入口（#20）：四种导入源、BM25 段落召回、口风统计与梗词候选。
 *
 * 实现在 corpus/ 下分文件：
 * - types.ts：数据形状、上限、来源类型、保留期窗口与 id 格式；
 * - store.ts：档案清洗、容量、保留期、按导入者删除与导出、召回；
 * - text.ts：解码、归一化与切段；
 * - local.ts：本地路径守卫与读取；
 * - url.ts：地址判定（按字节）、网址守卫与逐跳抓取；
 * - ffa.ts：FFA 内容包解析与校验；
 * - style.ts / terms.ts：口风统计与梗词挖掘（纯函数，分开）；
 * - settings.ts：面板默认值与读取；
 * - note.ts：当轮附注；
 * - panel.ts：语料维护面板 RPC；
 * - tools.ts：九个工具。
 *
 * 数据只写本模块命名空间
 * （<dataDir>/humanlike-remake/state/humanlike-corpus/corpus/index.json），
 * 原文绝不写进安装目录（packageDir）。
 * 本票不做：角色卡/世界书/提示词资产导入、API 嵌入、跨设备同步、FFA Hub 流程。
 */
export {
  CORPUS_STATE_NAME,
  CORPUS_STATE_VERSION,
  DAY_MS,
  FETCH_MAX_BYTES,
  FETCH_TIMEOUT_MS,
  MAX_DOCS,
  MAX_IMPORT_BYTES,
  MAX_PARAGRAPH_CHARS,
  MAX_REDIRECTS,
  MAX_SOURCES,
  MAX_TOTAL_CHARS,
  PARAGRAPH_TITLE_MAX,
  RECALL_K,
  RECALL_MAX,
  SNIPPET_MAX,
  SOURCE_LABEL_MAX,
  SOURCE_ORIGIN_MAX,
  SOURCE_KINDS,
  TERMS_LIMIT,
  TERMS_MAX,
  TOMBSTONE_CAP,
  cutoffOf,
  emptyCorpusData,
  paragraphIdOf,
  retentionWindow,
  sequenceOf,
  sourceIdOf,
} from './corpus/types.ts';
export type {
  CorpusData,
  CorpusImportInput,
  CorpusOwner,
  CorpusParagraph,
  CorpusSource,
  CorpusSourceKind,
  CorpusTombstone,
  RetentionWindow,
} from './corpus/types.ts';
export {
  CorpusStateError,
  deleteAll,
  deleteSource,
  exportBundleOf,
  importText,
  loadCorpus,
  ownsSource,
  paragraphsOf,
  pruneTo,
  readCorpusArchive,
  recallOf,
  requireCorpus,
  saveCorpus,
  scanWindowOf,
  sourceById,
  sweepRetention,
  totalCharsOf,
  visibleCorpus,
} from './corpus/store.ts';
export type {
  CorpusArchive,
  CorpusExportBundle,
  DeleteAllReport,
  DeleteSourceOutcome,
  ExportOutcome,
  ImportOutcome,
  PruneReport,
  RecallHit,
} from './corpus/store.ts';
export { CorpusImportError, decodeText, normalizeCorpusText, splitParagraphs } from './corpus/text.ts';
export { guardLocalPath, readLocalText } from './corpus/local.ts';
export {
  assertSafeTarget,
  defaultResolve,
  fetchCorpusUrl,
  isPrivateAddress,
  maskedUrl,
} from './corpus/url.ts';
export type { FetchedText, FetchCorpusOptions, ResolveHost } from './corpus/url.ts';
export { parseFfaBundle, verifyFfaSha } from './corpus/ffa.ts';
export type { FfaContent } from './corpus/ffa.ts';
export { FILLER_WORDS, TAIL_WORDS, renderStats, styleStatsOf } from './corpus/style.ts';
export type { CorpusStyleStats } from './corpus/style.ts';
export { mineTerms, renderTerms } from './corpus/terms.ts';
export type { MinedTerm, TermCount } from './corpus/terms.ts';
export { CORPUS_DEFAULTS, budgetOf, retentionOf } from './corpus/settings.ts';
export type { CorpusPanelKey } from './corpus/settings.ts';
export { corpusTurnNote } from './corpus/note.ts';
export { CORPUS_PANEL, CORPUS_PANEL_FACTS, corpusPanelMethods, invokeCorpusPanel } from './corpus/panel.ts';
export type { CorpusPanelEnvironment } from './corpus/panel.ts';
export {
  CORPUS_IMPLEMENTATIONS,
  CORPUS_EXPORT,
  CORPUS_FORGET,
  CORPUS_IMPORT_FFA,
  CORPUS_IMPORT_LOCAL,
  CORPUS_IMPORT_PASTE,
  CORPUS_IMPORT_URL,
  CORPUS_RECALL,
  CORPUS_STATS,
  CORPUS_TERMS,
} from './corpus/tools.ts';
