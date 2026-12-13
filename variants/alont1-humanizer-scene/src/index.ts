/** 扩展入口：默认导出 WorldDefinition。 */
export { HUMANLIKE as default, createHumanlikeWorld } from './definition.ts'
export {
  HUMANLIKE_DEFAULTS,
  HUMANLIKE_CONFIG_GROUPS,
  hoistEnabled,
  type HumanlikeConfigSection,
} from './config.ts'
export { HumanlikeWorld, type HumanlikeWorldOptions } from './world.ts'
export { HumanizerWorld, HUMANIZER_TOOL_DECL, type HumanizerWorldOptions } from './modules/humanizer/world.ts'
export { HUMANIZER_CONFIG_GROUP, HUMANIZER_DEFAULTS, type HumanizerConfigSection } from './modules/humanizer/config.ts'
export { FeelingModule, feelingToolDecls } from './modules/feeling/world.ts'
export {
  FEELING_MODULE_DEFAULTS,
  FEELING_MODULE_CONFIG_GROUP,
  type FeelingModuleConfig,
  type FeelingPromptMode,
} from './modules/feeling/config.ts'
