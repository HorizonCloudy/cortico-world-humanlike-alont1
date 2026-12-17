/**
 * 包入口：默认导出 WorldDefinition，装载器按 `cortico.kind === 'world'` 认它。
 * 包 cortico-world-humanlike-workshop，World id humanlike-workshop。
 *
 * 工具：workshop_schema / workshop_template / workshop_validate（#22）、
 * workshop_preview（#23）。export/import（#24）尚未实现，不写进 describe。
 */
export { HUMANLIKE_WORKSHOP as default, HUMANLIKE_WORKSHOP } from './world.ts';
export {
  HumanlikeWorkshopWorld,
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
export type { DraftsRootResult, HumanlikeWorkshopSection } from './config.ts';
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
