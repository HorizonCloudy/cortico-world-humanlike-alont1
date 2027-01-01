/**
 * humanlike-memory 家族包的测试夹具：临时数据目录、假宿主、A 级只读授权与包内往返调用。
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
import { MODULE_REGISTRY } from '../../src/registry.ts';
import { MEMORY_MODULE_ID, MEMORY_PACK_ID } from '../../src/modules/registrations.ts';
import { makeFakeHost } from './fake-host.ts';
import type { FakeHost } from './fake-host.ts';
import { writeSettings } from './grants.ts';
import { isolatedFamilyModules, packHarness, type PackHarness } from './pack-harness.ts';
import { PACKAGE_DIR, ask, callExec, isFailed, textOf } from './world.ts';

// 包与模块身份来自壳内注册表，夹具不再手写一份。
export { MEMORY_MODULE_ID, MEMORY_PACK_ID };
export const MEMORY_PACK_VERSION = '0.1.0';
export const MEMORY_PACK_DIR = join(PACKAGE_DIR, 'packs', MEMORY_PACK_ID);

export const MEMORY_SESSION_A = 'sess-a';
export const MEMORY_SENDER_A = 'private:u-a';
export const MEMORY_SESSION_B = 'sess-b';
export const MEMORY_SENDER_B = 'private:u-b';
export const MEMORY_GROUP_SESSION = 'sess-g';
export const MEMORY_GROUP_SENDER = 'group:g1';

/** A 级只读工具：授予后模块即可挂载。 */
export const MEMORY_READ_TOOLS = ['memory_recall', 'memory_inspect', 'memory_stats'] as const;

export function writeMemorySettings(
  path: string,
  options: {
    readonly modules?: Readonly<Record<string, boolean>>;
    readonly tools?: readonly string[];
    readonly scopes?: readonly string[];
  } = {},
  now?: Date,
): void {
  // 默认只给 A 会话授权：别的会话必须显式授权，测试才能证明「不借用别人的授权」。
  const scopes = options.scopes ?? [MEMORY_SESSION_A];
  const tools = options.tools ?? MEMORY_READ_TOOLS;
  // #117：memory 并入默认包；夹具隔离其它默认包模块，保持原单模块语义。
  const isolated = isolatedFamilyModules(MEMORY_MODULE_ID, options.modules);
  const modules = Object.fromEntries(
    Object.entries(isolated).map(([key, enabled]) => [
      moduleSwitchKey(MEMORY_PACK_ID, key),
      enabled,
    ]),
  );
  writeSettings(
    path,
    {
      grants: scopes.flatMap((scope) =>
        tools.map((toolId) => ({
          packId: MEMORY_PACK_ID,
          packVersion: MEMORY_PACK_VERSION,
          toolId,
          scope: sessionScope(scope),
          level: 'A' as const,
        })),
      ),
      ...(modules === undefined ? {} : { modules }),
    },
    now,
  );
}

export interface MemoryHarness extends PackHarness {
  /** 注入的网络端口被调用了几次；默认路径必须是 0。 */
  readonly fetchCalls: () => number;
}

export interface MemoryHarnessOptions {
  readonly modules?: Readonly<Record<string, boolean>>;
  readonly readTools?: readonly string[];
  readonly scopes?: readonly string[];
  readonly activePack?: string;
  readonly clock?: Clock;
  readonly start?: boolean;
  /** 预置进事件库的事件（可带附件引用）。 */
  readonly events?: Parameters<typeof makeFakeHost>[0];
  /** 附件句柄 → 字节：只有需要「有 blob 时按字节哈希」的用例才给。 */
  readonly blobs?: Readonly<Record<string, { bytes: Uint8Array; mime: string }>>;
}

export async function memoryHarness(t: TestContext, options: MemoryHarnessOptions = {}): Promise<MemoryHarness> {
  let fetchCalls = 0;
  const fetch: FetchPort = async () => {
    fetchCalls += 1;
    throw new Error('memory 默认路径不应联网');
  };

  const base = makeFakeHost(options.events ?? []);
  // 证明默认路径不调模型：任何 modelFacts 访问都直接炸掉。
  const host: FakeHost = {
    ...base,
    blob: (handle) => options.blobs?.[handle] ?? null,
    modelFacts: {
      model: () => {
        throw new Error('memory 默认路径不应调模型');
      },
      accepts: () => {
        throw new Error('memory 默认路径不应调模型');
      },
      contextWindow: () => {
        throw new Error('memory 默认路径不应调模型');
      },
    },
  };

  const harness = await packHarness(t, {
    dataDirPrefix: 'humanlike-memory-',
    botDirPrefix: 'humanlike-memory-bot-',
    cfg: {
      enabled: true,
      activePack: options.activePack ?? MEMORY_PACK_ID,
      packsRoot: '',
    },
    writeSettings: (path, now) =>
      writeMemorySettings(
        path,
        {
          ...(options.modules === undefined ? {} : { modules: options.modules }),
          ...(options.readTools === undefined ? {} : { tools: options.readTools }),
          ...(options.scopes === undefined ? {} : { scopes: options.scopes }),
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

/** 私聊来信。 */
export const memoryAskPrivate = (h: MemoryHarness, text: string, at?: Date): Promise<string | null> =>
  memoryAsk(h, text, {
    senderKey: MEMORY_SENDER_A,
    sessionKey: MEMORY_SESSION_A,
    sender: 'u-a',
    ...(at === undefined ? {} : { at }),
  });

/** 另一个人的私聊来信。 */
export const memoryAskPrivateB = (h: MemoryHarness, text: string, at?: Date): Promise<string | null> =>
  memoryAsk(h, text, {
    senderKey: MEMORY_SENDER_B,
    sessionKey: MEMORY_SESSION_B,
    sender: 'u-b',
    ...(at === undefined ? {} : { at }),
  });

/** 群聊来信。 */
export const memoryAskGroup = (h: MemoryHarness, text: string): Promise<string | null> =>
  memoryAsk(h, text, {
    senderKey: MEMORY_GROUP_SENDER,
    sessionKey: MEMORY_GROUP_SESSION,
    sender: 'u-b',
  });

/** 同一人换会话、或同一会话换人的来信：隔离用例要分别换一个维度。 */
export interface MemoryAskOptions {
  readonly senderKey: string;
  readonly sessionKey: string;
  readonly sender: string;
  readonly at?: Date;
  /** 随来信的附件引用（当轮图片）。 */
  readonly blobs?: ReadonlyArray<{ handle: string; mime: string; name?: string; fallbackText: string }>;
}

export const memoryAsk = (h: MemoryHarness, text: string, options: MemoryAskOptions): Promise<string | null> =>
  ask(h.host, text, {
    senderKey: options.senderKey,
    sessionKey: options.sessionKey,
    meta: { sender: { openid: options.sender } },
    ...(options.at === undefined ? {} : { ts: options.at.toISOString() }),
    ...(options.blobs === undefined ? {} : { blobs: options.blobs }),
  });

export interface MemoryExecOverrides {
  readonly operationId?: string;
  readonly session?: string;
}

/**
 * 每次调用换一个带工具前缀的 operationId：同一 id 不能用于不同的工具调用
 * （回执账本会拒绝），前缀让回执在调试时一眼看出是哪个工具。
 */
let operationSeq = 0;
const nextOperationId = (prefix: string): string => `op-${prefix}-${(operationSeq += 1)}`;

export const memoryExecArgs = (
  moduleId: string,
  toolId: string,
  args: Record<string, unknown> = {},
  overrides: MemoryExecOverrides = {},
): Record<string, unknown> => ({
  operationId: overrides.operationId ?? nextOperationId(toolId),
  packVersion: MEMORY_PACK_VERSION,
  moduleId,
  toolId,
  args,
});

export const memoryExec = (
  h: MemoryHarness,
  moduleId: string,
  toolId: string,
  args: Record<string, unknown> = {},
  overrides: MemoryExecOverrides = {},
): Promise<string | ToolOutcome> =>
  callExec(h.world, memoryExecArgs(moduleId, toolId, args, overrides), overrides.session ?? MEMORY_SESSION_A);

/** 面板 RPC：invoke 在类型上是可选的，缺了就说明这份 webUi 声明不完整。 */
export function memoryInvokePanel(h: MemoryHarness, method: string, args: unknown[] = []): Promise<unknown> {
  const invoke = h.world.webUi().invoke;
  if (invoke === undefined) throw new Error('壳没有面板 RPC');
  return invoke('authorization', method, args);
}

/** 记忆维护面板 RPC（panel id 来自注册表）。 */
export function memoryPanel(h: MemoryHarness, method: string, args: unknown[] = []): Promise<unknown> {
  const invoke = h.world.webUi().invoke;
  if (invoke === undefined) throw new Error('壳没有面板 RPC');
  return invoke(MODULE_REGISTRY.requirePanelId(MEMORY_MODULE_ID), method, args);
}

/**
 * B/C 级工具的完整确认流程：先拿待确认请求，再经面板确认，最后换新 operationId 执行。
 * overrides.operationId 作为前缀，避开「operationId 已用于另一次调用」的去重拒绝。
 */
export async function memoryAuthorizeAndExec(
  h: MemoryHarness,
  moduleId: string,
  toolId: string,
  args: Record<string, unknown>,
  overrides: MemoryExecOverrides = {},
): Promise<{ readonly before: string; readonly after: string }> {
  const prefix = overrides.operationId ?? `op-${toolId}-${(operationSeq += 1)}`;
  const session = overrides.session ?? MEMORY_SESSION_A;
  const first = await memoryExec(h, moduleId, toolId, args, { ...overrides, operationId: `${prefix}-ask` });
  const pending = (await memoryInvokePanel(h, 'pending')) as Array<{
    id: string;
    tool: { toolId: string };
    scope: { kind: string; sessionId?: string };
  }>;
  // 同一工具可能在多个会话各有一条待确认请求：按会话匹配，不拿别的会话的那条。
  const request = pending.find(
    (item) =>
      item.tool.toolId === toolId &&
      (item.scope.kind !== 'session' || item.scope.sessionId === session),
  );
  if (request === undefined) {
    // 常驻授权已存在（例如 B 级在同一启用期里确认过一次）：直接执行即可。
    if (isFailed(first)) throw new Error(`${toolId} 执行失败且没有待确认请求：${textOf(first)}`);
    return { before: textOf(first), after: textOf(first) };
  }
  await memoryInvokePanel(h, 'confirm', [request.id]);
  const second = await memoryExec(h, moduleId, toolId, args, { ...overrides, operationId: `${prefix}-do` });
  return { before: textOf(first), after: textOf(second) };
}
