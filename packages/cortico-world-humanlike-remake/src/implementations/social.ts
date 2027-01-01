/**
 * 默认包 social 模块的实现入口（#18，原 humanlike-social 家族包并入 #117）：社交画像、梗/黑话、审核与隐私裁剪。
 *
 * 本文件只是生产出口清单；实现在 social/ 下分文件：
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
 * （<dataDir>/humanlike-remake/state/humanlike-default/social/index.json；旧键 humanlike-social/social 由壳兜底）。
 * 本票不做：LLM 补释义（默认关且本轮不实现）、图片本体存储、跨包状态共享。
 */
export { SOCIAL_IMPLEMENTATIONS, socialTurnNote } from './social/tools.ts';
export { SOCIAL_MODULE_SWITCH_KEY, SOCIAL_PANEL, invokeSocialPanel } from './social/panel.ts';
