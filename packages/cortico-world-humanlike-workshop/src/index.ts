/**
 * 包入口：默认导出 WorldDefinition，装载器按 `cortico.kind === 'world'` 认它。
 * 包 cortico-world-humanlike-workshop，World id humanlike-workshop。
 *
 * 工具：workshop_schema / workshop_template / workshop_validate（#22）、
 * workshop_preview（#23）、workshop_export / workshop_import（#24）。
 *
 * 导出面只留外部真正要用的东西：World 定义与工具名、模板、草稿读取、预览，
 * 以及 bundle 格式的版本常量与解析入口。内部辅助（稳定序列化、排序、导出 / 导入
 * 的选项形状）留在各自模块里，不从这里漏出去。
 */
export { HUMANLIKE_WORKSHOP as default, HUMANLIKE_WORKSHOP } from './world.ts';
export {
  HumanlikeWorkshopWorld,
  TOOL_EXPORT,
  TOOL_IMPORT,
  TOOL_PREVIEW,
  TOOL_SCHEMA,
  TOOL_TEMPLATE,
  TOOL_VALIDATE,
} from './world.ts';
export type { HumanlikeWorkshopOptions } from './world.ts';
export { TEMPLATE_KINDS, templateFiles } from './templates.ts';
export type { TemplateKind } from './templates.ts';
export { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts';
export { resolveDraftsRoot } from './config.ts';
export type {
  DraftsRootResult,
  HumanlikeWorkshopSection,
  WorkshopPaths,
} from './config.ts';
export { readDraft } from './draft.ts';
export type { DraftRead } from './draft.ts';
export type { DraftErrorCode, DraftFailure } from './paths.ts';
export { BYTES_PER_TOKEN } from 'humanlike-playbook-schema';
export { measureText, previewPack } from './preview.ts';
export { renderPreview } from './preview-render.ts';
export type {
  InjectionEntry,
  InjectionSource,
  PlanPreview,
  PreviewFailure,
  PreviewResult,
  PreviewSuccess,
  TextCost,
} from './preview.ts';
export {
  BUNDLE_ERROR_CODES,
  BUNDLE_FORMAT,
  BUNDLE_FORMAT_VERSION,
  BUNDLE_MANIFEST_ALGORITHM,
  MAX_BUNDLE_BYTES,
  buildBundle,
  compareCodePoints,
  parseBundle,
} from './bundle.ts';
export type {
  Bundle,
  BundleCreatedWith,
  BundleErrorCode,
  BundleFailure,
  BundleFile,
  BundleManifest,
  BundlePack,
} from './bundle.ts';
