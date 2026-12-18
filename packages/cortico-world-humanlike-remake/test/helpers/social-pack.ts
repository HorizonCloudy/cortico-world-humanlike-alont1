/**
 * humanlike-social 家族包的测试夹具：只填 social 的差异，通用样板在 pack-harness.ts。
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

export const SOCIAL_PACK_ID = 'humanlike-social';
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

const SPEC = {
  packId: SOCIAL_PACK_ID,
  packVersion: SOCIAL_PACK_VERSION,
  readTools: SOCIAL_READ_TOOLS,
  defaultScopes: [SOCIAL_SESSION_A],
} as const;

export type SocialSettingsOptions = FamilySettingsOptions;

export function writeSocialSettings(
  path: string,
  options: SocialSettingsOptions = {},
  now?: Date,
): void {
  writeFamilySettings(path, SPEC, options, now);
}

export type SocialHarness = FamilyHarness;

export interface SocialHarnessOptions extends SocialSettingsOptions {
  readonly activePack?: string;
  readonly clock?: Clock;
  readonly start?: boolean;
  readonly events?: Parameters<typeof import('./fake-host.ts').makeFakeHost>[0];
}

export async function socialHarness(
  t: TestContext,
  options: SocialHarnessOptions = {},
): Promise<SocialHarness> {
  return familyPackHarness(t, {
    ...SPEC,
    dataDirPrefix: 'humanlike-social-',
    botDirPrefix: 'humanlike-social-bot-',
    fetchError: 'social 默认路径不应联网',
    modelError: 'social 默认路径不应调模型',
    ...options,
  });
}

export interface SocialAskOptions {
  readonly senderKey: string;
  readonly sessionKey: string;
  readonly sender: string;
  readonly at?: Date;
  readonly blobs?: PushOptions['blobs'];
}

export const socialAsk = (
  h: SocialHarness,
  text: string,
  options: SocialAskOptions,
): Promise<string | null> => familyAsk(h, text, options);

/** 私聊来信（默认 A）。 */
export const socialAskPrivate = (h: SocialHarness, text: string, at?: Date): Promise<string | null> =>
  socialAsk(h, text, {
    senderKey: SOCIAL_SENDER_A,
    sessionKey: SOCIAL_SESSION_A,
    sender: 'u-a',
    ...(at === undefined ? {} : { at }),
  });

/** 另一个人的私聊来信。 */
export const socialAskPrivateB = (h: SocialHarness, text: string, at?: Date): Promise<string | null> =>
  socialAsk(h, text, {
    senderKey: SOCIAL_SENDER_B,
    sessionKey: SOCIAL_SESSION_B,
    sender: 'u-b',
    ...(at === undefined ? {} : { at }),
  });

/** 群聊来信。 */
export const socialAskGroup = (
  h: SocialHarness,
  text: string,
  sender = 'u-b',
  at?: Date,
): Promise<string | null> =>
  socialAsk(h, text, {
    senderKey: SOCIAL_GROUP_SENDER,
    sessionKey: SOCIAL_GROUP_SESSION,
    sender,
    ...(at === undefined ? {} : { at }),
  });

export type SocialExecOverrides = FamilyExecOverrides;

export const socialExecArgs = (
  toolId: string,
  args: Record<string, unknown> = {},
  overrides: SocialExecOverrides = {},
): Record<string, unknown> =>
  familyExecArgs(SPEC, SOCIAL_MODULE_ID, toolId, args, overrides);

export const socialExec = (
  h: SocialHarness,
  toolId: string,
  args: Record<string, unknown> = {},
  overrides: SocialExecOverrides = {},
): Promise<string | ToolOutcome> =>
  familyExec(h, SPEC, SOCIAL_MODULE_ID, toolId, args, overrides);

/** 授权面板 RPC（确认 B/C 级请求）。 */
export function socialInvokePanel(h: SocialHarness, method: string, args: unknown[] = []): Promise<unknown> {
  return familyInvokePanel(h, method, args);
}

/** 社交画像面板 RPC（panel id = social）。 */
export function socialPanel(h: SocialHarness, method: string, args: unknown[] = []): Promise<unknown> {
  const invoke = h.world.webUi().invoke;
  if (invoke === undefined) throw new Error('壳没有面板 RPC');
  return invoke('social', method, args);
}

/**
 * B/C 级工具的完整确认流程：先拿待确认请求，再经面板确认，最后换新 operationId 执行。
 * overrides.operationId 作为前缀，避开「operationId 已用于另一次调用」的去重拒绝。
 */
export function socialAuthorizeAndExec(
  h: SocialHarness,
  toolId: string,
  args: Record<string, unknown>,
  overrides: SocialExecOverrides = {},
): Promise<{ readonly before: string; readonly after: string }> {
  return familyAuthorizeAndExec(
    h,
    (id, innerArgs, innerOverrides) => socialExec(h, id, innerArgs, innerOverrides),
    toolId,
    args,
    overrides,
  );
}
