/**
 * humanizer 模块的公开出口。
 */
export { HumanizerWorld, HUMANIZER_TOOL_DECL, type HumanizerWorldOptions } from './world.ts'
export { HUMANIZER_CONFIG_GROUP, HUMANIZER_DEFAULTS, type HumanizerConfigSection } from './config.ts'
export { TELLS, analyzeText, describeAnalysis, type TellDef, type TellHit, type TextAnalysis } from './tells.ts'
export { MODEL_FAMILIES, ModelProfileBook, buildHint, modelFamilyOf, profileSummary, type ModelProfile } from './model-profile.ts'
