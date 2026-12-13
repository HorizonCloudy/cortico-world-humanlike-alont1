/**
 * social 模块的公开出口。
 */
export { SocialWorld, SOCIAL_TOOL_DECL, type SocialWorldOptions } from './world.ts'
export { SOCIAL_CONFIG_GROUP, SOCIAL_DEFAULTS, type SocialConfigSection } from './config.ts'
export type {
  PersonProfile, GroupProfile, LexEntry, StickerAsset, TopicThread, StyleCard,
  ReviewItem, SocialData, SocialStudioSnapshot, SocialSyncResult,
} from './types.ts'
