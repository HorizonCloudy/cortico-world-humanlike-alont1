/**
 * humanlike-social 家族包的测试夹具：临时数据目录、假宿主、A 级只读授权与包内往返调用。
 * 合成数据：不涉及真实用户、不联网、不读本机。
 *
 * B/C 级工具不预置授权，走真实的面板确认流程（authorizeAndExec）：
 * 与生产同一条路径，不用测试后门直接写台账。
 */
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ToolOutcome } from 'cortico/core/types.ts';
import { moduleSwitchKey, sessionScope } from '../../src/index.ts';
import type { Clock } from '../../src/clock.ts';
import type { FetchPort } from '../../src/registry.ts';
import { makeFakeHost } from './fake-host.ts';
import type { FakeHost } from './fake-host.ts';
import { writeSettings } from './grants.ts';
import { packHarness, type PackHarness } from './pack-harness.ts';
import { PACKAGE_DIR, ask, callExec, isFailed, textOf, type PushOptions } from './world.ts';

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

export interface SocialSettingsOptions {
  readonly modules?: Readonly<Record<string, boolean>>;
  readonly tools?: readonly string[];
  readonly scopes?: readonly string[];
  /** 包面板值（不带包 id；写入时由夹具加上）。 */
  readonly panel?: Readonly<Record<string, unknown>>;
}

export function writeSocialSettings(
  path: string,
  options: SocialSettingsOptions = {},
  now?: Date,
): void {
  const scopes = options.scopes ?? [SOCIAL_SESSION_A];
  const tools = options.tools ?? SOCIAL_READ_TOOLS;
  const modules =
    options.modules === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(options.modules).map(([key, enabled]) => [
            moduleSwitchKey(SOCIAL_PACK_ID, key),
            enabled,
          ]),
        );
  writeSettings(
    path,
    {
      grants: scopes.flatMap((scope) =>
        tools.map((toolId) => ({
          packId: SOCIAL_PACK_ID,
          packVersion: SOCIAL_PACK_VERSION,
          toolId,
          scope: sessionScope(scope),
          level: 'A' as const,
        })),
      ),
      ...(modules === undefined ? {} : { modules }),
      ...(options.panel === undefined ? {} : { panel: { [SOCIAL_PACK_ID]: { ...options.panel } } }),
    },
    now,
  );
}

export interface SocialHarness extends PackHarness {
  /** 注入的网络端口被调用了几次；默认路径必须是 0。 */
  readonly fetchCalls: () => number;
}

export interface SocialHarnessOptions extends SocialSettingsOptions {
  readonly activePack?: string;
  readonly clock?: Clock;
  readonly start?: boolean;
  readonly events?: Parameters<typeof makeFakeHost>[0];
}

export async function socialHarness(
  t: TestContext,
  options: SocialHarnessOptions = {},
): Promise<SocialHarness> {
  let fetchCalls = 0;
  const fetch: FetchPort = async () => {
    fetchCalls += 1;
    throw new Error('social 默认路径不应联网');
  };
  const base = makeFakeHost(options.events ?? []);
  // 证明默认路径不调模型：任何 modelFacts 访问都直接炸掉。
  const host: FakeHost = {
    ...base,
    modelFacts: {
      model: () => {
        throw new Error('social 默认路径不应调模型');
      },
      accepts: () => {
        throw new Error('social 默认路径不应调模型');
      },
      contextWindow: () => {
        throw new Error('social 默认路径不应调模型');
      },
    },
  };
  const harness = await packHarness(t, {
    dataDirPrefix: 'humanlike-social-',
    botDirPrefix: 'humanlike-social-bot-',
    cfg: {
      enabled: true,
      activePack: options.activePack ?? SOCIAL_PACK_ID,
      packsRoot: '',
    },
    writeSettings: (path, now) =>
      writeSocialSettings(
        path,
        {
          ...(options.modules === undefined ? {} : { modules: options.modules }),
          ...(options.tools === undefined ? {} : { tools: options.tools }),
          ...(options.scopes === undefined ? {} : { scopes: options.scopes }),
          ...(options.panel === undefined ? {} : { panel: options.panel }),
        },
        now,
      ),
    fetch,
    host,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.start === undefined ? {} : { start: options.start }),
  });
  return { ...harness, fetchCalls: () => fetchCalls };
}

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
): Promise<string | null> =>
  ask(h.host, text, {
    senderKey: options.senderKey,
    sessionKey: options.sessionKey,
    meta: { sender: { openid: options.sender } },
    ...(options.at === undefined ? {} : { ts: options.at.toISOString() }),
    ...(options.blobs === undefined ? {} : { blobs: options.blobs }),
  });

export interface SocialExecOverrides {
  readonly operationId?: string;
  readonly session?: string;
}

let operationSeq = 0;
const nextOperationId = (prefix: string): string => `op-${prefix}-${(operationSeq += 1)}`;

export const socialExecArgs = (
  toolId: string,
  args: Record<string, unknown> = {},
  overrides: SocialExecOverrides = {},
): Record<string, unknown> => ({
  operationId: overrides.operationId ?? nextOperationId(toolId),
  packVersion: SOCIAL_PACK_VERSION,
  moduleId: SOCIAL_MODULE_ID,
  toolId,
  args,
});

export const socialExec = (
  h: SocialHarness,
  toolId: string,
  args: Record<string, unknown> = {},
  overrides: SocialExecOverrides = {},
): Promise<string | ToolOutcome> =>
  callExec(h.world, socialExecArgs(toolId, args, overrides), overrides.session ?? SOCIAL_SESSION_A);

/** 授权面板 RPC（确认 B/C 级请求）。 */
export function socialInvokePanel(h: SocialHarness, method: string, args: unknown[] = []): Promise<unknown> {
  const invoke = h.world.webUi().invoke;
  if (invoke === undefined) throw new Error('壳没有面板 RPC');
  return invoke('authorization', method, args);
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
export async function socialAuthorizeAndExec(
  h: SocialHarness,
  toolId: string,
  args: Record<string, unknown>,
  overrides: SocialExecOverrides = {},
): Promise<{ readonly before: string; readonly after: string }> {
  const prefix = overrides.operationId ?? `op-${toolId}-${(operationSeq += 1)}`;
  const session = overrides.session ?? SOCIAL_SESSION_A;
  const first = await socialExec(h, toolId, args, { ...overrides, operationId: `${prefix}-ask` });
  const pending = (await socialInvokePanel(h, 'pending')) as Array<{
    id: string;
    tool: { toolId: string };
    scope: { kind: string; sessionId?: string };
  }>;
  const request = pending.find(
    (item) =>
      item.tool.toolId === toolId &&
      (item.scope.kind !== 'session' || item.scope.sessionId === session),
  );
  if (request === undefined) {
    if (isFailed(first)) throw new Error(`${toolId} 执行失败且没有待确认请求：${textOf(first)}`);
    return { before: textOf(first), after: textOf(first) };
  }
  await socialInvokePanel(h, 'confirm', [request.id]);
  const second = await socialExec(h, toolId, args, { ...overrides, operationId: `${prefix}-do` });
  return { before: textOf(first), after: textOf(second) };
}
