/**
 * humanlike-emotion 家族包的测试夹具：只填 emotion 的差异，通用样板在 pack-harness.ts。
 * 合成数据：不涉及真实用户、不联网、不读本机。
 *
 * B/C 级工具不预置授权，走真实的面板确认流程（authorizeAndExec）：
 * 与生产同一条路径，不用测试后门直接写台账。
 */
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ToolOutcome } from 'cortico/core/types.ts';
import type { Clock } from '../../src/clock.ts';
import {
  familyAsk,
  familyAuthorizeAndExec,
  familyExec,
  familyExecArgs,
  familyInvokePanel,
  familyPackHarness,
  writeFamilySettings,
  type FamilyExecOverrides,
  type FamilyHarness,
  type FamilySettingsOptions,
} from './pack-harness.ts';
import { PACKAGE_DIR, type PushOptions } from './world.ts';

export const EMOTION_PACK_ID = 'humanlike-emotion';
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

const SPEC = {
  packId: EMOTION_PACK_ID,
  packVersion: EMOTION_PACK_VERSION,
  readTools: EMOTION_READ_TOOLS,
  defaultScopes: [EMOTION_SESSION_A],
} as const;

export type EmotionSettingsOptions = FamilySettingsOptions;

export function writeEmotionSettings(
  path: string,
  options: EmotionSettingsOptions = {},
  now?: Date,
): void {
  writeFamilySettings(path, SPEC, options, now);
}

export type EmotionHarness = FamilyHarness;

export interface EmotionHarnessOptions extends EmotionSettingsOptions {
  readonly activePack?: string;
  readonly clock?: Clock;
  readonly start?: boolean;
  readonly events?: Parameters<typeof import('./fake-host.ts').makeFakeHost>[0];
}

export async function emotionHarness(
  t: TestContext,
  options: EmotionHarnessOptions = {},
): Promise<EmotionHarness> {
  return familyPackHarness(t, {
    ...SPEC,
    dataDirPrefix: 'humanlike-emotion-',
    botDirPrefix: 'humanlike-emotion-bot-',
    fetchError: 'emotion 默认路径不应联网',
    modelError: 'emotion 默认路径不应调模型',
    ...options,
  });
}

export interface EmotionAskOptions {
  readonly senderKey: string;
  readonly sessionKey: string;
  readonly sender: string;
  readonly at?: Date;
  readonly blobs?: PushOptions['blobs'];
}

export const emotionAsk = (
  h: EmotionHarness,
  text: string,
  options: EmotionAskOptions,
): Promise<string | null> => familyAsk(h, text, options);

/** 私聊来信（默认 A）。 */
export const emotionAskPrivate = (h: EmotionHarness, text: string, at?: Date): Promise<string | null> =>
  emotionAsk(h, text, {
    senderKey: EMOTION_SENDER_A,
    sessionKey: EMOTION_SESSION_A,
    sender: 'u-a',
    ...(at === undefined ? {} : { at }),
  });

/** 另一个人的私聊来信。 */
export const emotionAskPrivateB = (h: EmotionHarness, text: string, at?: Date): Promise<string | null> =>
  emotionAsk(h, text, {
    senderKey: EMOTION_SENDER_B,
    sessionKey: EMOTION_SESSION_B,
    sender: 'u-b',
    ...(at === undefined ? {} : { at }),
  });

/** 群聊来信。 */
export const emotionAskGroup = (
  h: EmotionHarness,
  text: string,
  sender = 'u-b',
  at?: Date,
): Promise<string | null> =>
  emotionAsk(h, text, {
    senderKey: EMOTION_GROUP_SENDER,
    sessionKey: EMOTION_GROUP_SESSION,
    sender,
    ...(at === undefined ? {} : { at }),
  });

export type EmotionExecOverrides = FamilyExecOverrides;

export const emotionExecArgs = (
  toolId: string,
  args: Record<string, unknown> = {},
  overrides: EmotionExecOverrides = {},
): Record<string, unknown> =>
  familyExecArgs(SPEC, EMOTION_MODULE_ID, toolId, args, overrides);

export const emotionExec = (
  h: EmotionHarness,
  toolId: string,
  args: Record<string, unknown> = {},
  overrides: EmotionExecOverrides = {},
): Promise<string | ToolOutcome> =>
  familyExec(h, SPEC, EMOTION_MODULE_ID, toolId, args, overrides);

/** 授权面板 RPC（确认 B/C 级请求）。 */
export function emotionInvokePanel(h: EmotionHarness, method: string, args: unknown[] = []): Promise<unknown> {
  return familyInvokePanel(h, method, args);
}

/** 情绪维护面板 RPC（panel id = emotion）。 */
export function emotionPanel(h: EmotionHarness, method: string, args: unknown[] = []): Promise<unknown> {
  const invoke = h.world.webUi().invoke;
  if (invoke === undefined) throw new Error('壳没有面板 RPC');
  return invoke('emotion', method, args);
}

/**
 * B/C 级工具的完整确认流程：先拿待确认请求，再经面板确认，最后换新 operationId 执行。
 * overrides.operationId 作为前缀，避开「operationId 已用于另一次调用」的去重拒绝。
 */
export function emotionAuthorizeAndExec(
  h: EmotionHarness,
  toolId: string,
  args: Record<string, unknown>,
  overrides: EmotionExecOverrides = {},
): Promise<{ readonly before: string; readonly after: string }> {
  return familyAuthorizeAndExec(
    h,
    (id, innerArgs, innerOverrides) => emotionExec(h, id, innerArgs, innerOverrides),
    toolId,
    args,
    overrides,
  );
}
