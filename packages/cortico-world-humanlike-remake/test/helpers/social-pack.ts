/**
 * humanlike-social 模块（#117 起并入默认包 humanlike-default）的测试夹具：只填 social 的差异，通用样板在 pack-harness.ts。
 * 合成数据：不涉及真实用户、不联网、不读本机。
 *
 * B/C 级工具不预置授权，走真实的面板确认流程（authorizeAndExec）：
 * 与生产同一条路径，不用测试后门直接写台账。
 */
import { join } from 'node:path';
import {
  createFamilyFixture,
  type FamilyAskOptions,
  type FamilyExecOverrides,
  type FamilyFixtureOptions,
  type FamilyHarness,
  type FamilySettingsOptions,
} from './pack-harness.ts';
import { PACKAGE_DIR } from './world.ts';

export const SOCIAL_PACK_ID = 'humanlike-default';
export const SOCIAL_PACK_VERSION = '0.1.0';
export const SOCIAL_PACK_DIR = join(PACKAGE_DIR, 'packs', SOCIAL_PACK_ID);
export const SOCIAL_MODULE_ID = 'social';

export const SOCIAL_SESSION_A = 'sess-a';
export const SOCIAL_SENDER_A = 'private:u-a';
export const SOCIAL_SESSION_B = 'sess-b';
export const SOCIAL_SENDER_B = 'private:u-b';
export const SOCIAL_GROUP_SESSION = 'sess-g';
export const SOCIAL_GROUP_SENDER = 'group:g1';

/** A 级只读工具：授予后模块即可挂载。 */
export const SOCIAL_READ_TOOLS = ['social_profile', 'social_recall', 'social_review', 'social_export', 'social_stats'] as const;

const fixture = createFamilyFixture({
  packId: SOCIAL_PACK_ID,
  packVersion: SOCIAL_PACK_VERSION,
  moduleId: SOCIAL_MODULE_ID,
  readTools: SOCIAL_READ_TOOLS,
  defaultScopes: [SOCIAL_SESSION_A],
  dataDirPrefix: 'humanlike-social-',
  botDirPrefix: 'humanlike-social-bot-',
  fetchError: 'social 默认路径不应联网',
  modelError: 'social 默认路径不应调模型',
});

export type SocialSettingsOptions = FamilySettingsOptions;
export type SocialHarness = FamilyHarness;
export type SocialHarnessOptions = FamilyFixtureOptions;
export type SocialAskOptions = FamilyAskOptions;
export type SocialExecOverrides = FamilyExecOverrides;

export const socialHarness = fixture.harness;
export const socialAsk = fixture.ask;
/** 私聊来信（默认 A）。 */
export const socialAskPrivate = fixture.askPrivate;
/** 另一个人的私聊来信。 */
export const socialAskPrivateB = fixture.askPrivateB;
/** 群聊来信。 */
export const socialAskGroup = fixture.askGroup;
export const socialExec = fixture.exec;
/** 社交画像面板 RPC（panel id = social）。 */
export const socialPanel = fixture.panel;
export const socialAuthorizeAndExec = fixture.authorizeAndExec;
