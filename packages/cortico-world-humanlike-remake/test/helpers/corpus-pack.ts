/**
 * humanlike-corpus 模块（#117 起并入默认包 humanlike-default）的测试夹具：临时数据目录、假宿主、可注入的假网络与包内往返调用。
 * 合成数据：不涉及真实用户、不联网、不读本机。
 *
 * - 网络端口默认一调就抛（证明默认路径不联网）；要测网址导入时传自己的 respond。
 * - modelFacts 一碰就抛并计数（证明零模型调用）。
 * - B/C 级工具不预置授权，走真实的面板确认流程（familyAuthorizeAndExec）。
 * - 生命周期、设置文件与启停都复用 familyPackHarness，只填差异。
 */
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ToolOutcome } from 'cortico/core/types.ts';
import type { Clock } from '../../src/clock.ts';
import type { HumanlikeRemakeSection } from '../../src/index.ts';
import type { FetchPort, FetchResponseLike } from '../../src/registry.ts';
import { makeFakeHost } from './fake-host.ts';
import type { FakeHost } from './fake-host.ts';
import {
  familyAsk,
  familyAuthorizeAndExec,
  familyExec,
  familyPackHarness,
  isolatedFamilyModules,
  type FamilyExecOverrides,
  type FamilySettingsOptions,
  type PackHarness,
} from './pack-harness.ts';
import { PACKAGE_DIR, type PushOptions } from './world.ts';

export const CORPUS_PACK_ID = 'humanlike-default';
export const CORPUS_PACK_VERSION = '0.1.0';
export const CORPUS_PACK_DIR = join(PACKAGE_DIR, 'packs', CORPUS_PACK_ID);
export const CORPUS_MODULE_ID = 'corpus';

export const CORPUS_SESSION_A = 'sess-a';
export const CORPUS_SENDER_A = 'private:u-a';
export const CORPUS_GROUP_SESSION = 'sess-g';
export const CORPUS_GROUP_SENDER = 'group:g1';

/** A 级只读工具：授予后模块即可挂载（导入/删除另需 B/C 级确认）。 */
export const CORPUS_READ_TOOLS = [
  'corpus_recall',
  'corpus_stats',
  'corpus_terms',
  'corpus_export',
] as const;

export interface FakeFetchCall {
  readonly url: string;
  readonly redirect?: 'error' | 'manual';
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** 假网络：记录每次请求；respond 决定响应，不出网。 */
export function makeCorpusFetch(
  respond: (url: string, init: { signal?: AbortSignal }) => Promise<FetchResponseLike>,
): { readonly port: FetchPort; readonly calls: FakeFetchCall[] } {
  const calls: FakeFetchCall[] = [];
  const port: FetchPort = async (url, init) => {
    calls.push({
      url,
      ...(init.redirect === undefined ? {} : { redirect: init.redirect }),
      ...(init.method === undefined ? {} : { method: init.method }),
      ...(init.headers === undefined ? {} : { headers: init.headers }),
      ...(init.body === undefined ? {} : { body: init.body }),
    });
    return respond(url, init);
  };
  return { port, calls };
}

/** 一个普通的 200 响应。 */
export const okResponse = (text: string, headers: Record<string, string> = {}): FetchResponseLike => ({
  ok: true,
  status: 200,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  text: async () => text,
});

export interface CorpusHarness extends PackHarness {
  /** 假网络收到的请求；默认路径必须为空。 */
  readonly fetchCalls: () => readonly FakeFetchCall[];
  /** modelFacts 被访问的次数；默认路径必须是 0。 */
  readonly modelCalls: () => number;
}

export interface CorpusHarnessOptions extends FamilySettingsOptions {
  readonly activePack?: string;
  readonly clock?: Clock;
  readonly start?: boolean;
  readonly events?: Parameters<typeof makeFakeHost>[0];
  /** 网址导入用例的响应；不传时网络端口一调就抛。 */
  readonly respond?: (url: string, init: { signal?: AbortSignal }) => Promise<FetchResponseLike>;
  /** FFA 服务导入用例的配对配置与宿主密钥端口。 */
  readonly ffaPairing?: HumanlikeRemakeSection['ffaPairing'];
  readonly secret?: (name: string) => string;
  readonly storeSecret?: (name: string, value: string) => void;
}

export async function corpusHarness(
  t: TestContext,
  options: CorpusHarnessOptions = {},
): Promise<CorpusHarness> {
  const fetch = makeCorpusFetch(
    options.respond ??
      (async () => {
        throw new Error('corpus 默认路径不应联网');
      }),
  );
  let modelCalls = 0;
  const base = makeFakeHost(options.events ?? []);
  const modelError = (): never => {
    modelCalls += 1;
    throw new Error('corpus 默认路径不应调模型');
  };
  const host: FakeHost = {
    ...base,
    modelFacts: { model: modelError, accepts: modelError, contextWindow: modelError },
  };
  const harness = await familyPackHarness(t, {
    packId: CORPUS_PACK_ID,
    packVersion: CORPUS_PACK_VERSION,
    readTools: CORPUS_READ_TOOLS,
    defaultScopes: [CORPUS_SESSION_A],
    dataDirPrefix: 'humanlike-corpus-',
    botDirPrefix: 'humanlike-corpus-bot-',
    activePack: options.activePack,
    // 家族包测试默认打开 corpus（它在面板里默认关闭）；默认关闭的用例显式传 modules: {}。
    // 同时隔离默认包内其它模块（#117 并包后都在同一个包里）。
    modules: isolatedFamilyModules(CORPUS_MODULE_ID, options.modules ?? corpusEnabled()),
    tools: options.tools,
    scopes: options.scopes,
    panel: options.panel,
    fetch: fetch.port,
    host,
    ...(options.ffaPairing === undefined ? {} : { ffaPairing: options.ffaPairing }),
    ...(options.secret === undefined ? {} : { secret: options.secret }),
    ...(options.storeSecret === undefined ? {} : { storeSecret: options.storeSecret }),
    clock: options.clock,
    start: options.start,
    events: options.events,
  });
  return { ...harness, fetchCalls: () => fetch.calls, modelCalls: () => modelCalls };
}

/** 语料模块默认关闭：没写模块开关时，打开它要用显式设置。 */
export const corpusEnabled = (): Readonly<Record<string, boolean>> => ({ 'corpus.enabled': true });

export interface CorpusAskOptions {
  readonly senderKey: string;
  readonly sessionKey: string;
  readonly sender: string;
  readonly at?: Date;
  readonly blobs?: PushOptions['blobs'];
}

export const corpusAsk = (
  h: CorpusHarness,
  text: string,
  options: CorpusAskOptions,
): Promise<string | null> => familyAsk(h, text, options);

export const corpusAskPrivate = (h: CorpusHarness, text: string): Promise<string | null> =>
  corpusAsk(h, text, {
    senderKey: CORPUS_SENDER_A,
    sessionKey: CORPUS_SESSION_A,
    sender: 'u-a',
  });

export const corpusAskGroup = (h: CorpusHarness, text: string): Promise<string | null> =>
  corpusAsk(h, text, {
    senderKey: CORPUS_GROUP_SENDER,
    sessionKey: CORPUS_GROUP_SESSION,
    sender: 'u-b',
  });

export type CorpusExecOverrides = FamilyExecOverrides;

export const corpusExec = (
  h: CorpusHarness,
  toolId: string,
  args: Record<string, unknown> = {},
  overrides: CorpusExecOverrides = {},
): Promise<string | ToolOutcome> =>
  familyExec(
    h,
    {
      packId: CORPUS_PACK_ID,
      packVersion: CORPUS_PACK_VERSION,
      readTools: CORPUS_READ_TOOLS,
      defaultScopes: [CORPUS_SESSION_A],
    },
    CORPUS_MODULE_ID,
    toolId,
    args,
    overrides,
  );

/** 语料面板 RPC（场景/保留期/预算/维护）。 */
export function corpusInvokePanel(h: CorpusHarness, method: string, args: unknown[] = []): Promise<unknown> {
  const invoke = h.world.webUi().invoke;
  if (invoke === undefined) throw new Error('壳没有面板 RPC');
  return invoke('corpus', method, args);
}

/** B/C 级工具的完整确认流程：登记 → 面板确认 → 换新 operationId 执行。 */
export function corpusAuthorizeAndExec(
  h: CorpusHarness,
  toolId: string,
  args: Record<string, unknown>,
  overrides: CorpusExecOverrides = {},
): Promise<{ readonly before: string; readonly after: string }> {
  return familyAuthorizeAndExec(
    h,
    (id, innerArgs, innerOverrides) => corpusExec(h, id, innerArgs, innerOverrides),
    toolId,
    args,
    overrides,
  );
}
