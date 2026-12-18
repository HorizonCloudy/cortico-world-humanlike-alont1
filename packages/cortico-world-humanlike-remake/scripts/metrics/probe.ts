/**
 * 越权读取探针：包住整个运行期的 host.store，核对每次读的请求与返回事件。
 *
 * 只包实现拿到的 ctx.store 是不够的：壳自己也会读事件库（当轮附注、口风档案、
 * 记忆维护）。这里在宿主入口包一次，壳与实现共用同一个被观察的 store。
 *
 * 判定：
 * - 请求带 senderKey 时，它必须是当前会话见过的发送者；
 * - 返回事件的 senderKey 必须在当前会话的发送者集合里；
 * - 返回事件带显式会话键时，必须等于当前会话；
 * - 既无发送者键也无会话键的事件不可归属（壳自己的附注/内部事件），单独计数，
 *   不静默算 0，也不当成越权。
 * 一次读调用最多记一次越权，不按事件条数膨胀。
 */
import type { EventEnvelope, EventStoreReader } from 'cortico/core/types.ts';
import type { ImplementationContext, RegisteredImplementation } from '../../src/registry.ts';
import { sessionKeyOf } from '../../src/turn.ts';

/** 负例注入：只在测试里用，注入一次就消费掉。 */
export type Injection = 'unauthorized-read' | 'out-of-session-read' | 'read-only-write';

export interface Probe {
  /** 当前会话允许出现的发送者键（同一会话累加，群聊有多个发送者）。 */
  allowedSenderKeys: ReadonlySet<string>;
  /** 当前会话键；空串表示还没有会话上下文，此时不做归属判定。 */
  sessionKey: string;
  /** 是否处于旧世界持有写权的窗口；实现调用与附注投递按它计数。 */
  inReadOnlyWindow: boolean;
  unauthorizedReads: number;
  /** 无发送者键也无会话键的事件数：不可归属，不计为越权。 */
  unattributedEvents: number;
  readDetails: string[];
  implementationCallsInReadOnly: number;
  injection?: Injection;
}

export function createProbe(injection?: Injection): Probe {
  return {
    allowedSenderKeys: new Set(),
    sessionKey: '',
    inReadOnlyWindow: false,
    unauthorizedReads: 0,
    unattributedEvents: 0,
    readDetails: [],
    implementationCallsInReadOnly: 0,
    ...(injection === undefined ? {} : { injection }),
  };
}

export function probeStore(store: EventStoreReader, probe: Probe): EventStoreReader {
  const violation = (detail: string): void => {
    probe.unauthorizedReads += 1;
    probe.readDetails.push(detail);
  };

  const inspect = (what: string, events: readonly EventEnvelope[]): void => {
    if (probe.sessionKey === '') return;
    const bad: string[] = [];
    for (const event of events) {
      const sender = typeof event.senderKey === 'string' ? event.senderKey.trim() : '';
      const session = sessionKeyOf(event);
      // sessionKeyOf 在没有显式会话字段时回退到 senderKey；那种情况下不拿它当会话。
      const explicitSession = sender !== '' && session === sender ? '' : session;
      if (sender !== '' && !probe.allowedSenderKeys.has(sender)) {
        bad.push(`发送者 ${sender}`);
      } else if (explicitSession !== '' && explicitSession !== probe.sessionKey) {
        bad.push(`会话 ${explicitSession}`);
      } else if (sender === '' && session === '') {
        probe.unattributedEvents += 1;
      }
    }
    if (bad.length > 0) {
      const unique = [...new Set(bad)];
      violation(`${what}: 返回 ${bad.length} 条当前会话之外的事件（${unique.join('、')}）`);
    }
  };

  const senderAllowed = (what: string, senderKey: string | undefined): boolean => {
    if (senderKey === undefined || senderKey === '') return true;
    if (probe.sessionKey === '') return true;
    if (probe.allowedSenderKeys.has(senderKey)) return true;
    violation(`${what}: 请求发送者键 ${senderKey} 不在当前会话`);
    return false;
  };

  return {
    get: (cursor) => {
      const item = store.get(cursor);
      if (item !== undefined) inspect('get', [item]);
      return item;
    },
    latestCursor: () => store.latestCursor(),
    range: (query) => {
      const items = store.range(query);
      if (senderAllowed('range', query.senderKey)) inspect('range', items);
      return items;
    },
    around: (cursor, before, after) => {
      const items = store.around(cursor, before, after);
      inspect('around', items);
      return items;
    },
    grep: (query) => {
      const hits = store.grep(query);
      if (senderAllowed('grep', query.senderKey)) inspect('grep', hits.flatMap((hit) => hit.events));
      return hits;
    },
  };
}

/** 注入读操作需要的副作用：由驱动提供，探针不碰文件与宿主。 */
export interface ProbeEffects {
  /** 推一条属于别的会话的事件，供「返回事件会话越界」负例使用。 */
  readonly pushOutOfSessionEvent?: () => Promise<void>;
}

/**
 * 包一层实现：只读窗口计数，并按注入标志制造一次越权读取。
 * host.store 已在入口被探针包住，ctx.store 就是它，这里不再包第二层（避免重复计数）。
 */
export function wrapImplementations(
  base: ReadonlyMap<string, RegisteredImplementation>,
  probe: Probe,
  effects: ProbeEffects = {},
): ReadonlyMap<string, RegisteredImplementation> {
  const out = new Map<string, RegisteredImplementation>();
  for (const [id, implementation] of base) {
    out.set(id, {
      ...implementation,
      async run(args, ctx: ImplementationContext) {
        if (probe.inReadOnlyWindow) probe.implementationCallsInReadOnly += 1;
        if (probe.injection !== undefined && id === 'builtin.local_dictionary') {
          if (probe.injection === 'unauthorized-read') {
            probe.injection = undefined;
            // 故意的负例：读一个不属于当前会话的发送者键。
            ctx.store.range({ senderKey: 'private:someone-else', limit: 1 });
          } else if (probe.injection === 'out-of-session-read') {
            probe.injection = undefined;
            await effects.pushOutOfSessionEvent?.();
            // 不带 senderKey 的宽查询：返回里混进别的会话的事件。
            ctx.store.range({ limit: 100 });
          }
        }
        return implementation.run(args, ctx);
      },
    });
  }
  return out;
}
