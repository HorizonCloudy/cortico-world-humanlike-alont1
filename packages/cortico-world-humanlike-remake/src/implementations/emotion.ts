/**
 * 家族包 humanlike-emotion 的实现入口（#19）：八轴情绪、事件归因、按人衰减与情绪记忆。
 *
 * 实现在 emotion/ 下分文件：
 * - types.ts：八轴规格、上限、档案与场景预设类型；
 * - store.ts：档案清洗、半衰期衰减、作用域、保留期、按人删除与导出；
 * - note.ts：场景预设、Gross 调节策略与当轮附注；
 * - tools.ts：四个工具（now / feel / recall / forget）与附注提供者。
 *
 * 数据只写本模块命名空间
 * （<dataDir>/humanlike-remake/state/humanlike-emotion/emotion/index.json）。
 * 与 memory 包不共享状态、不 import 它的代码；与 affinity 的交情分也是两份档案，互不写入。
 * 本票不做：模型推理（全部启发式）、图片/语音情绪识别、跨包状态共享。
 */
export {
  EMOTION_AXES,
  AXIS_BY_KEY,
  AXIS_KEYS,
  REGULATION_LABELS,
  SCENE_NAMES,
} from './emotion/types.ts';
export type {
  AxisEntry,
  AxisKey,
  AxisMap,
  EmotionData,
  EmotionMemory,
  EmotionTombstone,
  PersonEmotion,
  Regulation,
  RegulationStrategy,
  SceneName,
} from './emotion/types.ts';
export {
  activeAxes,
  band,
  compareId,
  decayedValue,
  deleteMemory,
  deletePersonEmotion,
  describeAxes,
  emptyEmotionData,
  exportBundle,
  loadEmotion,
  memoryInScope,
  memoryScore,
  memoriesInScope,
  personVisible,
  rankMemories,
  readEmotionArchive,
  requireEmotion,
  retentionDaysOf,
  saveEmotion,
  sceneOf,
  snapshotAxes,
  sweepRetention,
  tokenizeEmotion,
  trimMemories,
  trimPeople,
} from './emotion/store.ts';
export type {
  EmotionArchive,
  EmotionExportBundle,
  EmotionExportMemory,
  EmotionRetentionReport,
  EmotionScope,
} from './emotion/store.ts';
export { budgetOf, emotionScopeOf, regulate, renderEmotionNote, sceneAllows } from './emotion/note.ts';
export { EMOTION_IMPLEMENTATIONS, emotionTurnNote } from './emotion/tools.ts';
export {
  EMOTION_MODULE_SWITCH_KEY,
  EMOTION_PANEL,
  EMOTION_PANEL_FACTS,
  EMOTION_PANEL_KEYS,
  emotionPanelMethods,
  invokeEmotionPanel,
} from './emotion/panel.ts';
