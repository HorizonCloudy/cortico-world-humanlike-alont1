/**
 * 包入口：默认导出 WorldDefinition，装载器按 `cortico.kind === 'world'` 认它。
 * 包 cortico-world-humanlike-workshop，World id humanlike-workshop。
 *
 * 本票（#22）只声明 workshop_schema / workshop_template / workshop_validate。
 * preview（#23）与 export/import（#24）尚未实现，不写进 describe。
 */
export { HUMANLIKE_WORKSHOP as default, HUMANLIKE_WORKSHOP } from './world.ts';
export {
  HumanlikeWorkshopWorld,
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
