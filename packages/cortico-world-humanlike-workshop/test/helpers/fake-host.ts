/** 假 WorldHost：工坊的单测只需要 start(host) 能拿到一个形状正确的宿主，不依赖真实 Coopanion。 */
import type { EventStoreReader, Logger, WorldHost } from 'cortico/core/types.ts';

export const noopLogger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  emit: () => {},
  child: () => noopLogger,
};

export function makeFakeHost(): WorldHost {
  const store: EventStoreReader = {
    get: () => undefined,
    latestCursor: () => 0,
    range: () => [],
    around: () => [],
    grep: () => [],
  };

  return {
    store,
    pushEvent: async (input) => ({
      cursor: 0,
      type: input.type,
      ts: input.ts,
      source: input.source,
      origin: input.origin ?? 'external',
      text: input.text,
      ...(input.senderKey === undefined ? {} : { senderKey: input.senderKey }),
      ...(input.meta === undefined ? {} : { meta: input.meta }),
    }),
    pushDeferred: () => {},
    drainPendingEvents: async () => [],
    modelFacts: { model: () => 'fake', accepts: () => false, contextWindow: () => undefined },
    blob: () => null,
    reportUsage: () => {},
    log: noopLogger,
  };
}
