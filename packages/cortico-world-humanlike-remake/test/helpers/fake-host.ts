/** 假 WorldHost：只为壳的单测提供它用到的那几个成员，不依赖真实 Coopanion。 */
import type {
  BlobInput,
  BlobRef,
  CognitionHost,
  DeferredEventSpec,
  EventEnvelope,
  EventRangeQuery,
  EventStoreReader,
  LLMUsage,
  Logger,
  TriggerMode,
  WorldHost,
} from 'cortico/core/types.ts';
import { WORLD_ID } from '../../src/identity.ts';

/** pushEvent 的入参：从宿主接口取，不在测试里另抄一份。 */
export type PushEventInput = Parameters<WorldHost['pushEvent']>[0];

/** 入队的一条延迟渲染项；trigger 用来断言附注只 piggyback、不唤醒模型。 */
export interface DeferredRecord {
  readonly spec: DeferredEventSpec;
  readonly trigger?: TriggerMode;
}

export interface FakeHost extends WorldHost {
  /** 事件库读取次数（range + grep）：判断实现有没有真的被执行。 */
  storeReads(): number;
  /** 已入队、尚未渲染的延迟项；renderNext 按排队顺序消费。 */
  readonly deferred: DeferredRecord[];
  /** 经 pushEvent 落库的事件；渲染附注不走这里。 */
  readonly pushed: EventEnvelope[];
  /** 每次 store.range 的查询参数，用来断言读取带 limit、游标从哪里推进。 */
  readonly rangeQueries: EventRangeQuery[];
  /** 每次 reportUsage 的入参记录。 */
  readonly usageReports: LLMUsage[];
  /** 渲染队首延迟项；没有待渲染项时返回 undefined。 */
  renderNext(): Promise<string | null | undefined>;
  /**
   * 落一封带附件的事件：附件已是落库形状（BlobRef，含 MIME）。
   * 宿主接口的 BlobInput 只描述「待保存」的输入，测试要断言的是落库后的引用。
   */
  pushBlobEvent(input: Omit<PushEventInput, 'blobs'> & { blobs?: readonly BlobRef[] }): Promise<EventEnvelope>;
}

/**
 * 宿主 pushEvent 入参 → 落库引用。字节输入在假宿主里没有真正的附件库，
 * 用稳定占位句柄；句柄输入保留句柄，MIME 由调用方显式给（见 pushBlobEvent）。
 */
const blobRefsOf = (inputs: readonly BlobInput[] | undefined): BlobRef[] | undefined => {
  if (inputs === undefined) return undefined;
  return inputs.map((item, index) =>
    'handle' in item
      ? { handle: item.handle, mime: 'application/octet-stream', fallbackText: item.fallbackText }
      : { handle: `test:blob-${index}`, mime: item.mime, fallbackText: item.fallbackText },
  );
};

export const noopLogger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  emit: () => {},
  child: () => noopLogger,
};

export function event(cursor: number, text: string, meta?: Record<string, unknown>): EventEnvelope {
  return {
    cursor,
    type: 'test.message',
    ts: new Date(0).toISOString(),
    source: 'test',
    origin: 'external',
    text,
    ...(meta === undefined ? {} : { meta }),
  };
}

export interface FakeHostOptions {
  /** 模型认知端口（#124）：提供后 host.cognition 可用；缺省宿主不提供模型端口。 */
  readonly cognition?: CognitionHost;
}

export function makeFakeHost(events: readonly EventEnvelope[] = [], options: FakeHostOptions = {}): FakeHost {
  const stored = [...events];
  let reads = 0;
  const deferred: DeferredRecord[] = [];
  const pushed: EventEnvelope[] = [];
  const rangeQueries: EventRangeQuery[] = [];
  const usageReports: LLMUsage[] = [];

  const store: EventStoreReader = {
    get: (cursor) => stored.find((item) => item.cursor === cursor),
    latestCursor: () => (stored.length === 0 ? 0 : Math.max(...stored.map((item) => item.cursor))),
    // 按宿主契约过滤，而不是整库返回：测试才能证明壳真的只看新来信。
    range: (query) => {
      reads += 1;
      rangeQueries.push(query);
      let items = stored.filter(
        (item) =>
          (query.fromCursor === undefined || item.cursor >= query.fromCursor) &&
          (query.toCursor === undefined || item.cursor <= query.toCursor) &&
          (query.senderKey === undefined || item.senderKey === query.senderKey) &&
          (query.source === undefined || item.source === query.source) &&
          (query.origin === undefined || item.origin === query.origin),
      );
      if (query.limit !== undefined) items = items.slice(-query.limit);
      return items;
    },
    around: (cursor, before, after) => {
      const index = stored.findIndex((item) => item.cursor === cursor);
      if (index < 0) return [];
      return stored.slice(Math.max(0, index - before), index + after + 1);
    },
    grep: (query) => {
      reads += 1;
      const keyword = query.keyword.toLowerCase();
      return stored
        .filter((item) => item.text.toLowerCase().includes(keyword))
        .slice(0, query.limit ?? 50)
        .map((item) => ({ hitCursor: item.cursor, events: [item] }));
    },
  };

  return {
    storeReads: () => reads,
    deferred,
    pushed,
    rangeQueries,
    usageReports,
    ...(options.cognition === undefined ? {} : { cognition: options.cognition }),
    store,
    renderNext: async () => {
      const next = deferred.shift();
      if (next === undefined) return undefined;
      const rendered = await next.spec.render();
      if (rendered === null) return null;
      return typeof rendered === 'string' ? rendered : rendered.text;
    },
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
        ...(input.blobs === undefined ? {} : { blobs: blobRefsOf(input.blobs) }),
      };
      stored.push(envelope);
      pushed.push(envelope);
      return envelope;
    },
    pushBlobEvent: async (input) => {
      const envelope: EventEnvelope = {
        cursor: stored.length + 1,
        type: input.type,
        ts: input.ts,
        source: input.source,
        origin: input.origin ?? 'external',
        text: input.text,
        ...(input.senderKey === undefined ? {} : { senderKey: input.senderKey }),
        ...(input.meta === undefined ? {} : { meta: input.meta }),
        ...(input.blobs === undefined ? {} : { blobs: [...input.blobs] }),
      };
      stored.push(envelope);
      pushed.push(envelope);
      return envelope;
    },
    pushDeferred: (input, opts) => {
      deferred.push({
        spec: { ...input, source: WORLD_ID, origin: input.origin ?? 'external' },
        trigger: opts?.trigger,
      });
    },
    drainPendingEvents: async () => [],
    modelFacts: { model: () => 'fake', accepts: () => false, contextWindow: () => undefined },
    blob: () => null,
    reportUsage: (usage) => {
      usageReports.push(usage);
    },
    log: noopLogger,
  };
}
