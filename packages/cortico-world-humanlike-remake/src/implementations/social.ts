/**
 * 家族包 humanlike-social 的实现入口（#18）：社交画像、梗/黑话、审核与隐私裁剪。
 *
 * 本文件只是出口清单；实现在 social/ 下分文件：
 * - types.ts：数据模型、上限与面板取值；
 * - text.ts：分词、n-gram、TF-IDF、PMI、左右熵、表情 token、情绪与风格指纹（全零模型）；
 * - store.ts：档案清洗、保存、保留期、上限、按人删除/导出；
 * - scope.ts：作用域（按人/群/工作场景）与黑名单；
 * - analyze.ts：来信归一化、画像/话题/词条统计；
 * - review.ts：候选发现与审核（批准前不进提示词）；
 * - note.ts：当轮附注（场景预设、预算与隐私裁剪）；
 * - tools.ts：八个工具与附注提供者；
 * - panel.ts：面板 RPC。
 *
 * 数据只写本模块命名空间
 * （<dataDir>/humanlike-remake/state/humanlike-social/social/index.json）。
 * 本票不做：LLM 补释义（默认关且本轮不实现）、图片本体存储、跨包状态共享。
 */
export * from './social/types.ts';
export {
  boundaryEntropy,
  clamp01,
  countTokens,
  emojiTokens,
  entropy,
  extractNgrams,
  foldNeighbor,
  foldStyle,
  freshStyle,
  isLaughter,
  jaccard,
  neighborsOf,
  pmi,
  registerOf,
  sentimentScore,
  stickerTokens,
  styleHintOf,
  tfidfTop,
  tokenizeSocial,
  topicLabelOf,
  weekKey,
} from './social/text.ts';
export {
  clearAll,
  deletePerson,
  deletePersonData,
  emptySocialData,
  exportPerson,
  loadSocial,
  pruneCaps,
  readSocialArchive,
  requireSocial,
  saveSocial,
  saveSocialState,
  sweepRetention,
  termCount,
  termFirst,
  termLast,
  termNeighbors,
  termWeeks,
} from './social/store.ts';
export {
  canSeeGroupProfile,
  canSeePersonProfile,
  formatScopeKey,
  isOptedOut,
  optOutIds,
  parseScopeKey,
  personScopeVisible,
  sceneAllows,
  sceneOf,
  socialScopeOf,
} from './social/scope.ts';
export type { ChannelKind, ScopeKey, SocialScope } from './social/scope.ts';
export { clampRetentionDays } from './social/limits.ts';
export {
  applyInbound,
  inboundOf,
  redactSocialText,
  refreshGroupSummary,
  summarizeGroup,
  summarizePerson,
  termView,
} from './social/analyze.ts';
export type { Inbound } from './social/analyze.ts';
export {
  approveReview,
  approvedForScope,
  byCountThenConfidence,
  byReviewPriority,
  enqueueReview,
  generateCandidates,
  knownTerm,
  pmiOfTerm,
  rejectReview,
  reviewCounts,
  reviewInScope,
} from './social/review.ts';
export type { CandidateOptions, NewReviewInput } from './social/review.ts';
export { budgetOf, clampBudget, renderSocialNote } from './social/note.ts';
export type { SocialNoteOptions } from './social/note.ts';
export { SOCIAL_IMPLEMENTATIONS, socialTurnNote } from './social/tools.ts';
export {
  SOCIAL_MODULE_SWITCH_KEY,
  SOCIAL_PANEL,
  SOCIAL_PANEL_FACTS,
  SOCIAL_PANEL_KEYS,
  invokeSocialPanel,
  socialPanelMethods,
} from './social/panel.ts';
export type { SocialPanelKey } from './social/panel.ts';
export type { SocialPanelEnvironment } from './social/panel.ts';
