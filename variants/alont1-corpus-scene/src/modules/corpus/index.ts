/**
 * corpus 模块的公开出口。
 */
export { CorpusWorld, type CorpusWorldOptions } from './world.ts'
export { CORPUS_CONFIG_GROUP, CORPUS_DEFAULTS, type CorpusConfigSection } from './config.ts'
export type {
  CorpusDoc, CorpusSource, CorpusMeta, CorpusStudioSnapshot, CorpusImportResult, CorpusSearchHit,
  ImportPreview, PromptEntry, CharacterCard, LorebookEntry, LexCandidate, FfaEntry,
} from './types.ts'
