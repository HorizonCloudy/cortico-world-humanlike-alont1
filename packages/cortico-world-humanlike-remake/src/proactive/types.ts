/**
 * 主动联系的核心类型：意图、来源、授权身份与调度结果。
 *
 * 核心区分：**意图不是发送**。包只能通过预审实现登记「想联系」的意图
 * （内容、时机偏好、理由）；真正持有 pushEvent 的只有调度器（scheduler.ts）。
 * 这样静默时段、间隔、每日额度、婉拒退避与去重就不可能被某个包绕开。
 *
 * 配置、台账与声明的解析分别在 config.ts / state.ts / declaration.ts；
 * 这里只放它们共用的形状，避免一个文件同时担四职。
 */
import type { EventEnvelope } from 'cortico/core/types.ts';
import type { AuthLevel } from '../authorization/levels.ts';
import type { PackIdentity } from '../identity.ts';
import { WORLD_ID } from '../identity.ts';

/** 壳发出的主动联系事件类型；describe.events 与推送共用。 */
export const PROACTIVE_TYPE = `${WORLD_ID}.proactive`;

/**
 * 这条事件是不是壳经调度器发出的主动联系。
 * 判据只此一份：origin internal、source 是本世界、meta.intentId（scheduler 推送时写）。
 * 口风档案用它区分「真正发出去的回复」与回执、附注等内部事件。
 */
export function isProactiveSent(
  event: Pick<EventEnvelope, 'origin' | 'source' | 'meta'>,
): boolean {
  return (
    event.origin === 'internal' &&
    event.source === WORLD_ID &&
    typeof event.meta?.['intentId'] === 'string'
  );
}

/** 解析类操作的统一结果：配置、台账与声明共用一种形状。 */
export type ProactiveParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

/* ── 意图 ───────────────────────────────────────────────────────── */

/** 包声明的意图正文：内容与时机偏好都是包给的文本，调度器不改写、不生成。 */
export interface ProactiveDeclaration {
  /** 同一事件的稳定键；同一键只提醒一次。 */
  readonly eventKey: string;
  /** 要联系的内容（原样进入事件正文）。 */
  readonly content: string;
  /** 为什么想联系（给人看，也写进事件 meta）。 */
  readonly reason: string;
  /** 时机偏好：不早于这个时刻（ISO 8601）。 */
  readonly notBefore?: string;
  /** 过期时刻（ISO 8601）：过了就丢弃，不再发送。 */
  readonly expiresAt?: string;
}

/** 意图的来源：哪个包、模块、工具、会话登记的。 */
export interface ProactiveOrigin {
  readonly pack: PackIdentity;
  readonly moduleId: string;
  readonly toolId: string;
  readonly sessionId?: string;
  /** 登记时的谈话键（群键/私聊键）：事件 meta.conv 用它，口风校准才认得出是哪个谈话。 */
  readonly conversationKey?: string;
}

/**
 * 登记意图时的授权身份：发送前按它复核。
 * - enablementId：宿主重启/stop 后不再匹配；
 * - level + sessionId：撤销、过期、C 级令牌已焚毁后不再匹配。
 */
export interface ProactiveAuthorization {
  readonly level: AuthLevel;
  readonly sessionId: string;
  readonly enablementId: string;
}

/** 待发意图：声明 + 来源 + 授权身份 + 身份与登记时刻。 */
export interface ProactiveIntent extends ProactiveDeclaration, ProactiveOrigin {
  readonly id: string;
  readonly enqueuedAt: string;
  readonly authorization: ProactiveAuthorization;
}

/** 登记意图的结果：成功带意图 id，失败只有给人看的原因。 */
export type ProactiveEnqueue =
  | { readonly ok: true; readonly id: string; readonly text: string }
  /** dedupe：同一事件已提醒或已在队列——调用方不必回退 occurrence。 */
  | { readonly ok: false; readonly text: string; readonly dedupe?: boolean };

/** 面板写方法的统一结果：成功与失败都返回给人看的一句话，不抛业务错误。 */
export type ProactiveActionResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly text: string };

/** 一次调度尝试的结局：发了一条、结果未知、丢弃了意图，或被硬限制挡住。 */
export type ProactiveOutcome =
  | { readonly kind: 'sent'; readonly intent: ProactiveIntent; readonly cursor: number }
  | { readonly kind: 'unknown'; readonly intent: ProactiveIntent; readonly error: string }
  | { readonly kind: 'dropped'; readonly intent: ProactiveIntent; readonly reason: string }
  | { readonly kind: 'blocked'; readonly reason: string };

/**
 * 发送前复核授权的结论：
 * - drop：授权已永久失效（撤销、过期、重启、令牌已用），意图作废；
 * - block：暂时无法判定（台账读不了），本轮不发送也不丢弃。
 */
export type ProactiveAuthorizationCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly disposition: 'drop' | 'block' };
