/**
 * humanlike-emotion 模块（#117 起并入默认包 humanlike-default）的测试夹具：只填 emotion 的差异，通用样板在 pack-harness.ts。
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

export const EMOTION_PACK_ID = 'humanlike-default';
export const EMOTION_PACK_VERSION = '0.1.0';
export const EMOTION_PACK_DIR = join(PACKAGE_DIR, 'packs', EMOTION_PACK_ID);
export const EMOTION_MODULE_ID = 'emotion';

export const EMOTION_SESSION_A = 'sess-a';
export const EMOTION_SENDER_A = 'private:u-a';
export const EMOTION_SESSION_B = 'sess-b';
export const EMOTION_SENDER_B = 'private:u-b';
export const EMOTION_GROUP_SESSION = 'sess-g';
export const EMOTION_GROUP_SENDER = 'group:g1';

/** A 级只读工具：授予后模块即可挂载。 */
export const EMOTION_READ_TOOLS = ['emotion_now', 'emotion_recall'] as const;

const fixture = createFamilyFixture({
  packId: EMOTION_PACK_ID,
  packVersion: EMOTION_PACK_VERSION,
  moduleId: EMOTION_MODULE_ID,
  readTools: EMOTION_READ_TOOLS,
  defaultScopes: [EMOTION_SESSION_A],
  dataDirPrefix: 'humanlike-emotion-',
  botDirPrefix: 'humanlike-emotion-bot-',
  fetchError: 'emotion 默认路径不应联网',
  modelError: 'emotion 默认路径不应调模型',
});

export type EmotionSettingsOptions = FamilySettingsOptions;
export type EmotionHarness = FamilyHarness;
export type EmotionHarnessOptions = FamilyFixtureOptions;
export type EmotionAskOptions = FamilyAskOptions;
export type EmotionExecOverrides = FamilyExecOverrides;

export const emotionHarness = fixture.harness;
export const emotionAsk = fixture.ask;
/** 私聊来信（默认 A）。 */
export const emotionAskPrivate = fixture.askPrivate;
/** 另一个人的私聊来信。 */
export const emotionAskPrivateB = fixture.askPrivateB;
/** 群聊来信。 */
export const emotionAskGroup = fixture.askGroup;
export const emotionExec = fixture.exec;
/** 授权面板 RPC（确认 B/C 级请求）。 */
export const emotionInvokePanel = fixture.invokePanel;
/** 情绪维护面板 RPC（panel id = emotion）。 */
export const emotionPanel = fixture.panel;
export const emotionAuthorizeAndExec = fixture.authorizeAndExec;
