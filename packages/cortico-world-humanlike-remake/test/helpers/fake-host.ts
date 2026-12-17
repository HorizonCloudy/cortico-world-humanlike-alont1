/** 假 WorldHost：只为壳的单测提供它用到的那几个成员，不依赖真实 Coopanion。 */
import type { EventEnvelope, EventStoreReader, Logger, WorldHost } from 'cortico/core/types.ts';

export interface FakeHost extends WorldHost {
  /** 每次 grep 的关键词，用来断言实现有没有被再次执行。 */
  readonly grepKeywords: string[];
}

export const noopLogger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  emit: () => {},
  child: () => noopLogger,
};

export function event(cursor: number, text: string): EventEnvelope {
  return {
    cursor,
    type: 'test.message',
    ts: new Date(0).toISOString(),
    source: 'test',
    origin: 'external',
    text,
  };
}

export function makeFakeHost(events: readonly EventEnvelope[] = []): FakeHost {
  const stored = [...events];
  const grepKeywords: string[] = [];

  const store: EventStoreReader = {
    get: (cursor) => stored.find((item) => item.cursor === cursor),
    latestCursor: () => (stored.length === 0 ? 0 : Math.max(...stored.map((item) => item.cursor))),
    range: () => [...stored],
    around: () => [...stored],
    grep: (query) => {
      grepKeywords.push(query.keyword);
      const keyword = query.keyword.toLowerCase();
      return stored
        .filter((item) => item.text.toLowerCase().includes(keyword))
        .slice(0, query.limit ?? 50)
        .map((item) => ({ hitCursor: item.cursor, events: [item] }));
    },
  };

  return {
    grepKeywords,
    store,
    pushEvent: async (input) => {
      const envelope: EventEnvelope = {
        cursor: stored.length + 1,
        type: input.type,
        ts: input.ts,
        source: input.source,
        origin: input.origin ?? 'external',
        text: input.text,
        ...(input.senderKey === undefined ? {} : { senderKey: input.senderKey }),
        ...(input.meta === undefined ? {} : { meta: input.meta }),
      };
      stored.push(envelope);
      return envelope;
    },
    pushDeferred: () => {},
    drainPendingEvents: async () => [],
    modelFacts: { model: () => 'fake', accepts: () => false, contextWindow: () => undefined },
    blob: () => null,
    reportUsage: () => {},
    log: noopLogger,
  };
}
