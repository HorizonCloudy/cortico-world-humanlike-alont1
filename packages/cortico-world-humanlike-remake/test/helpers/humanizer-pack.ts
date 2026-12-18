/**
 * humanlike-humanizer 家族包的测试夹具：只填 humanizer 的差异，通用样板在 pack-harness.ts。
 * 合成数据：不涉及真实用户、不联网、不读本机。
 *
 * 宿主替身只让 modelFacts.model() 可读（返回可切换的模型名并计数）；
 * accepts/contextWindow 一碰就抛，证明本包只读模型名、不查能力、更不调模型。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { EventEnvelope } from 'cortico/core/types.ts';
import type { Clock } from '../../src/clock.ts';
import { makeFakeHost, type FakeHost, type PushEventInput } from './fake-host.ts';
import {
  familyAsk,
  familyPackHarness,
  writeFamilySettings,
  type FamilyHarness,
  type FamilySettingsOptions,
} from './pack-harness.ts';
import { PACKAGE_DIR } from './world.ts';

export const HUMANIZER_PACK_ID = 'humanlike-humanizer';
export const HUMANIZER_PACK_VERSION = '0.1.0';
export const HUMANIZER_PACK_DIR = join(PACKAGE_DIR, 'packs', HUMANIZER_PACK_ID);
export const HUMANIZER_MODULE_ID = 'humanizer';

export const HUMANIZER_SESSION_A = 'sess-a';
export const HUMANIZER_SENDER_A = 'private:u-a';
export const HUMANIZER_SESSION_B = 'sess-b';
export const HUMANIZER_SENDER_B = 'private:u-b';
export const HUMANIZER_GROUP_SESSION = 'sess-g';
export const HUMANIZER_GROUP_SENDER = 'group:g1';

/** 没有工具：授权面为空。 */
export const HUMANIZER_READ_TOOLS: readonly string[] = [];

const SPEC = {
  packId: HUMANIZER_PACK_ID,
  packVersion: HUMANIZER_PACK_VERSION,
  readTools: HUMANIZER_READ_TOOLS,
  defaultScopes: [HUMANIZER_SESSION_A],
} as const;

/** 模型名可切换、能力查询一碰就抛的宿主。 */
export interface HumanizerHost extends FakeHost {
  /** modelFacts.model() 被读了几次。 */
  readonly modelReads: () => number;
  /** accepts/contextWindow 被读了几次（必须一直是 0）。 */
  readonly capabilityReads: () => number;
  setModel(name: string): void;
}

export function makeHumanizerHost(events: readonly EventEnvelope[] = []): HumanizerHost {
  const base = makeFakeHost(events);
  let model = 'qwen3-235b';
  let modelReads = 0;
  let capabilityReads = 0;
  return {
    ...base,
    modelFacts: {
      model: () => {
        modelReads += 1;
        return model;
      },
      accepts: () => {
        capabilityReads += 1;
        throw new Error('humanizer 不应查询模型能力');
      },
      contextWindow: () => {
        capabilityReads += 1;
        throw new Error('humanizer 不应查询模型能力');
      },
    },
    modelReads: () => modelReads,
    capabilityReads: () => capabilityReads,
    setModel: (name: string) => {
      model = name;
    },
  };
}

export type HumanizerSettingsOptions = FamilySettingsOptions;

export function writeHumanizerSettings(
  path: string,
  options: HumanizerSettingsOptions = {},
  now?: Date,
): void {
  writeFamilySettings(path, SPEC, options, now);
}

export type HumanizerHarness = FamilyHarness & { readonly host: HumanizerHost };

export interface HumanizerHarnessOptions extends HumanizerSettingsOptions {
  readonly activePack?: string;
  readonly clock?: Clock;
  readonly start?: boolean;
  readonly events?: readonly EventEnvelope[];
  readonly host?: HumanizerHost;
}

export async function humanizerHarness(
  t: TestContext,
  options: HumanizerHarnessOptions = {},
): Promise<HumanizerHarness> {
  const host = options.host ?? makeHumanizerHost(options.events ?? []);
  const harness = await familyPackHarness(t, {
    ...SPEC,
    dataDirPrefix: 'humanlike-humanizer-',
    botDirPrefix: 'humanlike-humanizer-bot-',
    fetchError: 'humanizer 默认路径不应联网',
    ...options,
    host,
  });
  return { ...harness, host };
}

/** 私聊来信（默认 A）。 */
export const humanizerAsk = (
  h: HumanizerHarness,
  text: string,
  at?: Date,
): Promise<string | null> =>
  familyAsk(h, text, {
    senderKey: HUMANIZER_SENDER_A,
    sessionKey: HUMANIZER_SESSION_A,
    sender: 'u-a',
    ...(at === undefined ? {} : { at }),
  });

/** 另一个人的私聊来信。 */
export const humanizerAskB = (
  h: HumanizerHarness,
  text: string,
  at?: Date,
): Promise<string | null> =>
  familyAsk(h, text, {
    senderKey: HUMANIZER_SENDER_B,
    sessionKey: HUMANIZER_SESSION_B,
    sender: 'u-b',
    ...(at === undefined ? {} : { at }),
  });

/** 群聊来信。 */
export const humanizerAskGroup = (
  h: HumanizerHarness,
  text: string,
  sender = 'u-b',
  at?: Date,
): Promise<string | null> =>
  familyAsk(h, text, {
    senderKey: HUMANIZER_GROUP_SENDER,
    sessionKey: HUMANIZER_GROUP_SESSION,
    sender,
    ...(at === undefined ? {} : { at }),
  });

export interface OwnOutputOptions {
  readonly senderKey?: string;
  readonly sessionKey?: string;
  readonly at?: Date;
  readonly origin?: PushEventInput['origin'];
  readonly source?: string;
  readonly type?: string;
  readonly meta?: Record<string, unknown>;
}

/**
 * 发送者键 → QQ 目标会话对象（`{kind, id}`，与真实信封同一形状）。
 * 出站事件的 senderKey 是 bot 自己的号，谈话归属要看 conv；测试默认按发送者键补上，
 * 让「自己回复」与「来信」落在同一个谈话里。
 */
function convOf(senderKey: string | undefined): Record<string, unknown> | undefined {
  if (senderKey === undefined) return undefined;
  const at = senderKey.indexOf(':');
  if (at <= 0) return undefined;
  const kind = senderKey.slice(0, at);
  const id = senderKey.slice(at + 1);
  if (kind === '') return undefined;
  return { kind, id };
}

/**
 * 落一条「自己发出的回复」：默认是外部出站回显（meta.direction=outbound + 目标 conv），
 * 与真实宿主保存已发送消息的形状一致。测试可以改成 internal + intentId 模拟主动联系，
 * 或改成原生 QQ 的 qq.self。
 */
export async function pushOwnOutput(
  host: HumanizerHost,
  text: string,
  options: OwnOutputOptions = {},
): Promise<EventEnvelope> {
  const conv = convOf(options.senderKey);
  return host.pushEvent({
    type: options.type ?? 'test.message',
    ts: (options.at ?? new Date('2026-12-17T10:00:00Z')).toISOString(),
    source: options.source ?? 'test',
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    text,
    ...(options.senderKey === undefined ? {} : { senderKey: options.senderKey }),
    meta: {
      direction: 'outbound',
      ...(conv === undefined ? {} : { conv }),
      ...(options.sessionKey === undefined ? {} : { sessionKey: options.sessionKey }),
      ...options.meta,
    },
  });
}

/** 私聊 A 里的一条自己回复。 */
export const pushOwnOutputA = (
  h: HumanizerHarness,
  text: string,
  options: OwnOutputOptions = {},
): Promise<EventEnvelope> =>
  pushOwnOutput(h.host, text, {
    senderKey: HUMANIZER_SENDER_A,
    sessionKey: HUMANIZER_SESSION_A,
    ...options,
  });

/** 私聊 B 里的一条自己回复。 */
export const pushOwnOutputB = (
  h: HumanizerHarness,
  text: string,
  options: OwnOutputOptions = {},
): Promise<EventEnvelope> =>
  pushOwnOutput(h.host, text, {
    senderKey: HUMANIZER_SENDER_B,
    sessionKey: HUMANIZER_SESSION_B,
    ...options,
  });

/** 档案文件路径：<stateRoot>/humanlike-humanizer/humanizer/profile.json。 */
export const humanizerStatePath = (h: HumanizerHarness): string =>
  join(h.stateRoot, HUMANIZER_PACK_ID, HUMANIZER_MODULE_ID, 'profile.json');

/** 读档案原文（不存在时 undefined）。 */
export function readHumanizerState(h: HumanizerHarness): string | undefined {
  try {
    return readFileSync(humanizerStatePath(h), 'utf8');
  } catch {
    return undefined;
  }
}

/** 一段典型的 AI 腔：命中多类，供统计与提示测试用。 */
export const SLOP =
  '总的来说，这不是简单的优化，而是彻底的赋能——显著提升体验——形成闭环。' +
  '首先，我们要对齐颗粒度；其次，形成组合拳；最后，进行底层逻辑的梳理。' +
  '值得注意的是，我们需要我帮你总结一下吗？' +
  '总而言之，未来可期，希望对你有帮助！';
