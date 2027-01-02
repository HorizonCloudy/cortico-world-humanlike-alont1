/**
 * 家族包测试夹具的共用骨架：临时数据目录、写权放行的旧世界配置、设置文件、
 * World 实例、假宿主与启停。
 *
 * 各家族包只提供自己的设置种子、宿主替身与额外返回值（见 default-pack / memory-pack），
 * 不各抄一套样板；生命周期与清理只在这里一处。
 */
import { WORLD_ID } from '../../src/identity.ts';
import { readFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ToolOutcome } from 'cortico/core/types.ts';
import type { HumanlikeRemakeSection } from '../../src/index.ts';
import { HumanlikeRemakeWorld, moduleSwitchKey, sessionScope } from '../../src/index.ts';
import type { Clock } from '../../src/clock.ts';
import type { FetchPort, RegisteredImplementation } from '../../src/registry.ts';
import { makeFakeHost } from './fake-host.ts';
import type { FakeHost } from './fake-host.ts';
import { writeSettings } from './grants.ts';
import { tempDir } from './pack.ts';
import { PACKAGE_DIR, ask, callExec, isFailed, textOf } from './world.ts';

export interface PackHarness {
  readonly world: HumanlikeRemakeWorld;
  readonly cfg: HumanlikeRemakeSection;
  readonly host: FakeHost;
  readonly dataDir: string;
  readonly botDir: string;
  readonly settingsPath: string;
  readonly stateRoot: string;
}

export interface PackHarnessOptions {
  readonly dataDirPrefix: string;
  readonly botDirPrefix: string;
  readonly cfg: HumanlikeRemakeSection;
  /** 写设置文件（授权、模块开关、面板值）；now 来自注入时钟。 */
  readonly writeSettings: (path: string, now?: Date) => void;
  /** 安装目录；模拟卸载时指向一个没有 packs 的目录。 */
  readonly packageDir?: string;
  readonly clock?: Clock;
  readonly fetch?: FetchPort;
  /** @internal 网址导入的 DNS 解析；缺省真实解析。 */
  readonly resolveHost?: (host: string) => Promise<readonly string[]>;
  /** 宿主密钥读/写端口；FFA 配对用例注入。 */
  readonly secret?: (name: string) => string;
  readonly storeSecret?: (name: string, value: string) => void;
  /** 宿主替身：默认 makeFakeHost()。 */
  readonly host?: FakeHost;
  /** 宿主剩余时间（毫秒，#124）：不传视为不限。 */
  readonly hostRemainingMs?: () => number | undefined;
  readonly start?: boolean;
  /** 测试替身实现目录；缺省用壳的预审实现。 */
  readonly implementations?: ReadonlyMap<string, RegisteredImplementation>;
}

/** 旧世界未启用：写权放行；配置段与传入的壳配置一致，模拟宿主从同一份 config.json 读取。 */
export function writeWritableGate(botDir: string, section?: HumanlikeRemakeSection): void {
  const worlds: Record<string, unknown> = { humanlike: { enabled: false } };
  if (section !== undefined) worlds[WORLD_ID] = { ...section };
  writeFileSync(join(botDir, 'config.json'), JSON.stringify({ worlds }));
}

export async function packHarness(t: TestContext, options: PackHarnessOptions): Promise<PackHarness> {
  const dataDir = tempDir(options.dataDirPrefix);
  const botDir = tempDir(options.botDirPrefix);
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(botDir, { recursive: true, force: true });
  });

  mkdirSync(botDir, { recursive: true });
  writeWritableGate(botDir, options.cfg);
  const settingsPath = join(dataDir, 'humanlike-remake', 'settings.json');
  options.writeSettings(settingsPath, options.clock?.wallNow());

  const world = new HumanlikeRemakeWorld({
    cfg: options.cfg,
    persist: (patch) => {
      const file = join(botDir, 'config.json');
      const data = JSON.parse(readFileSync(file, 'utf8'));
      data.worlds[WORLD_ID] = { ...data.worlds[WORLD_ID], ...patch };
      writeFileSync(file, JSON.stringify(data));
      Object.assign(options.cfg, patch);
    },
    botDir,
    dataDir,
    packageDir: options.packageDir ?? PACKAGE_DIR,
    timezone: 'UTC',
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.resolveHost === undefined ? {} : { resolveHost: options.resolveHost }),
    ...(options.secret === undefined ? {} : { secret: options.secret }),
    ...(options.storeSecret === undefined ? {} : { storeSecret: options.storeSecret }),
    ...(options.implementations === undefined ? {} : { implementations: options.implementations }),
    ...(options.hostRemainingMs === undefined ? {} : { hostRemainingMs: options.hostRemainingMs }),
  });
  t.after(async () => {
    await world.stop();
  });

  const host = options.host ?? makeFakeHost();
  if (options.start !== false) await world.start(host);
  return {
    world,
    cfg: options.cfg,
    host,
    dataDir,
    botDir,
    settingsPath,
    stateRoot: join(dataDir, 'humanlike-remake', 'state'),
  };
}

/* ── 家族包通用夹具：emotion / social 只填差异，不各抄一套 ──────── */

/**
 * 默认包 humanlike-default 的全部模块 id（#117 并入五个家族模块后共 16 个）。
 * 家族夹具用它隔离不相关模块：只留下被测模块，保持原单模块包的断言口径。
 */
export const DEFAULT_PACK_MODULE_IDS = [
  'affinity',
  'life',
  'together',
  'mind',
  'pulse',
  'voice',
  'feeling',
  'clock',
  'learn',
  'real',
  'group',
  'memory',
  'social',
  'emotion',
  'corpus',
  'humanizer',
] as const;

/** 家族夹具的隔离开关：关闭默认包内其它模块；被测模块由自身默认/显式开关判定。 */
export function isolatedFamilyModules(
  moduleId: string,
  overrides?: Readonly<Record<string, boolean>>,
): Readonly<Record<string, boolean>> {
  const base: Record<string, boolean> = {};
  for (const id of DEFAULT_PACK_MODULE_IDS) {
    if (id === moduleId) continue;
    base[`${id}.enabled`] = false;
  }
  return { ...base, ...(overrides ?? {}) };
}

export interface FamilySettingsOptions {
  readonly modules?: Readonly<Record<string, boolean>>;
  readonly tools?: readonly string[];
  readonly scopes?: readonly string[];
  /** 包面板值（不带包 id；写入时由夹具加上）。 */
  readonly panel?: Readonly<Record<string, unknown>>;
}

/** 一个家族包的身份与默认授权面。 */
export interface FamilyPackSpec {
  readonly packId: string;
  readonly packVersion: string;
  readonly readTools: readonly string[];
  readonly defaultScopes: readonly string[];
}

/** 写家族包的壳设置：A 级只读授权、模块开关与面板值。 */
export function writeFamilySettings(
  path: string,
  spec: FamilyPackSpec,
  options: FamilySettingsOptions = {},
  now?: Date,
): void {
  const scopes = options.scopes ?? spec.defaultScopes;
  const tools = options.tools ?? spec.readTools;
  const modules =
    options.modules === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(options.modules).map(([key, enabled]) => [
            moduleSwitchKey(spec.packId, key),
            enabled,
          ]),
        );
  writeSettings(
    path,
    {
      grants: scopes.flatMap((scope) =>
        tools.map((toolId) => ({
          packId: spec.packId,
          packVersion: spec.packVersion,
          toolId,
          scope: sessionScope(scope),
          level: 'A' as const,
        })),
      ),
      ...(modules === undefined ? {} : { modules }),
      ...(options.panel === undefined ? {} : { panel: { [spec.packId]: { ...options.panel } } }),
    },
    now,
  );
}

export interface FamilyHarnessOptions extends FamilySettingsOptions, FamilyPackSpec {
  readonly dataDirPrefix: string;
  readonly botDirPrefix: string;
  readonly activePack?: string;
  readonly clock?: Clock;
  readonly start?: boolean;
  readonly events?: Parameters<typeof makeFakeHost>[0];
  /** 自定义网络端口（例如需要记录每次请求的家族包）；缺省是一调就抛的端口。 */
  readonly fetch?: FetchPort;
  /** FFA 配对/内容分发配置；缺省不启用。 */
  readonly ffaPairing?: HumanlikeRemakeSection['ffaPairing'];
  /** 宿主密钥读/写端口；FFA 用例注入。 */
  readonly secret?: (name: string) => string;
  readonly storeSecret?: (name: string, value: string) => void;
  /** 自定义宿主替身（例如要计数 modelFacts 访问）；缺省是 modelFacts 一碰就抛的宿主。 */
  readonly host?: FakeHost;
  /** 注入网络端口被调用时的报错文案（同时证明默认路径不联网）。 */
  readonly fetchError?: string;
  /** 访问 modelFacts 时的报错文案（同时证明默认路径不调模型）。 */
  readonly modelError?: string;
}

export interface FamilyHarness extends PackHarness {
  /** 注入的网络端口被调用了几次；默认路径必须是 0。 */
  readonly fetchCalls: () => number;
}

/** 家族包共用夹具：临时目录、设置文件、World、假宿主与启停只在这里一处。 */
export async function familyPackHarness(
  t: TestContext,
  options: FamilyHarnessOptions,
): Promise<FamilyHarness> {
  let fetchCalls = 0;
  const fetch: FetchPort =
    options.fetch ??
    (async () => {
      fetchCalls += 1;
      throw new Error(options.fetchError ?? '家族包默认路径不应联网');
    });
  const base = makeFakeHost(options.events ?? []);
  // 证明默认路径不调模型：任何 modelFacts 访问都直接炸掉。
  const modelError = options.modelError ?? '家族包默认路径不应调模型';
  const host: FakeHost =
    options.host ?? {
      ...base,
      modelFacts: {
        model: () => {
          throw new Error(modelError);
        },
        accepts: () => {
          throw new Error(modelError);
        },
        contextWindow: () => {
          throw new Error(modelError);
        },
      },
    };
  const harness = await packHarness(t, {
    dataDirPrefix: options.dataDirPrefix,
    botDirPrefix: options.botDirPrefix,
    cfg: {
      enabled: true,
      activePack: options.activePack ?? options.packId,
      packsRoot: '',
      ...(options.ffaPairing === undefined ? {} : { ffaPairing: options.ffaPairing }),
    },
    writeSettings: (path, now) =>
      writeFamilySettings(
        path,
        {
          packId: options.packId,
          packVersion: options.packVersion,
          readTools: options.readTools,
          defaultScopes: options.defaultScopes,
        },
        options,
        now,
      ),
    fetch,
    host,
    ...(options.secret === undefined ? {} : { secret: options.secret }),
    ...(options.storeSecret === undefined ? {} : { storeSecret: options.storeSecret }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.start === undefined ? {} : { start: options.start }),
  });
  return { ...harness, fetchCalls: () => fetchCalls };
}

export interface FamilyAskOptions {
  readonly senderKey: string;
  readonly sessionKey: string;
  readonly sender: string;
  readonly at?: Date;
  readonly blobs?: ReadonlyArray<{
    handle: string;
    mime: string;
    name?: string;
    fallbackText: string;
  }>;
}

/** 家族包的来信：与普通 ask 同一路径，只是把发送者字段填齐。 */
export const familyAsk = (
  h: PackHarness,
  text: string,
  options: FamilyAskOptions,
): Promise<string | null> =>
  ask(h.host, text, {
    senderKey: options.senderKey,
    sessionKey: options.sessionKey,
    meta: { sender: { openid: options.sender } },
    ...(options.at === undefined ? {} : { ts: options.at.toISOString() }),
    ...(options.blobs === undefined ? {} : { blobs: options.blobs }),
  });

export interface FamilyExecOverrides {
  readonly operationId?: string;
  readonly session?: string;
}

let familyOperationSeq = 0;
const nextFamilyOperationId = (prefix: string): string =>
  `op-${prefix}-${(familyOperationSeq += 1)}`;

export const familyExecArgs = (
  spec: Pick<FamilyPackSpec, 'packVersion'>,
  moduleId: string,
  toolId: string,
  args: Record<string, unknown> = {},
  overrides: FamilyExecOverrides = {},
): Record<string, unknown> => ({
  operationId: overrides.operationId ?? nextFamilyOperationId(toolId),
  packVersion: spec.packVersion,
  moduleId,
  toolId,
  args,
});

export const familyExec = (
  h: PackHarness,
  spec: FamilyPackSpec,
  moduleId: string,
  toolId: string,
  args: Record<string, unknown> = {},
  overrides: FamilyExecOverrides = {},
): Promise<string | ToolOutcome> =>
  callExec(h.world, familyExecArgs(spec, moduleId, toolId, args, overrides), overrides.session ?? spec.defaultScopes[0]);

/** 授权面板 RPC（确认 B/C 级请求）。 */
export function familyInvokePanel(h: PackHarness, method: string, args: unknown[] = []): Promise<unknown> {
  const invoke = h.world.webUi().invoke;
  if (invoke === undefined) throw new Error('壳没有面板 RPC');
  return invoke('authorization', method, args);
}

/** 家族夹具的差异面：包身份、模块 id、临时目录前缀与默认报错文案。 */
export interface FamilyFixtureSpec extends FamilyPackSpec {
  readonly moduleId: string;
  readonly dataDirPrefix: string;
  readonly botDirPrefix: string;
  readonly fetchError: string;
  readonly modelError: string;
}

export interface FamilyFixtureOptions extends FamilySettingsOptions {
  readonly activePack?: string;
  readonly clock?: Clock;
  readonly start?: boolean;
  readonly events?: Parameters<typeof makeFakeHost>[0];
}

export interface FamilyFixture {
  readonly harness: (t: TestContext, options?: FamilyFixtureOptions) => Promise<FamilyHarness>;
  readonly ask: (h: FamilyHarness, text: string, options: FamilyAskOptions) => Promise<string | null>;
  readonly askPrivate: (h: FamilyHarness, text: string, at?: Date) => Promise<string | null>;
  readonly askPrivateB: (h: FamilyHarness, text: string, at?: Date) => Promise<string | null>;
  readonly askGroup: (
    h: FamilyHarness,
    text: string,
    sender?: string,
    at?: Date,
  ) => Promise<string | null>;
  readonly exec: (
    h: FamilyHarness,
    toolId: string,
    args?: Record<string, unknown>,
    overrides?: FamilyExecOverrides,
  ) => Promise<string | ToolOutcome>;
  readonly invokePanel: (h: FamilyHarness, method: string, args?: unknown[]) => Promise<unknown>;
  readonly panel: (h: FamilyHarness, method: string, args?: unknown[]) => Promise<unknown>;
  readonly authorizeAndExec: (
    h: FamilyHarness,
    toolId: string,
    args: Record<string, unknown>,
    overrides?: FamilyExecOverrides,
  ) => Promise<{ readonly before: string; readonly after: string }>;
}

const FAMILY_SESSION_A = 'sess-a';
const FAMILY_SESSION_B = 'sess-b';
const FAMILY_GROUP_SESSION = 'sess-g';

/** 家族包夹具的共用生成器；各家族只填差异面。 */
export function createFamilyFixture(spec: FamilyFixtureSpec): FamilyFixture {
  const packSpec: FamilyPackSpec = {
    packId: spec.packId,
    packVersion: spec.packVersion,
    readTools: spec.readTools,
    defaultScopes: spec.defaultScopes,
  };
  const harness = (t: TestContext, options: FamilyFixtureOptions = {}): Promise<FamilyHarness> =>
    familyPackHarness(t, {
      ...packSpec,
      dataDirPrefix: spec.dataDirPrefix,
      botDirPrefix: spec.botDirPrefix,
      fetchError: spec.fetchError,
      modelError: spec.modelError,
      ...options,
      modules: isolatedFamilyModules(spec.moduleId, options.modules),
    });
  const ask = (h: FamilyHarness, text: string, options: FamilyAskOptions): Promise<string | null> =>
    familyAsk(h, text, options);
  const askPrivate = (h: FamilyHarness, text: string, at?: Date): Promise<string | null> =>
    ask(h, text, {
      senderKey: 'private:u-a',
      sessionKey: FAMILY_SESSION_A,
      sender: 'u-a',
      ...(at === undefined ? {} : { at }),
    });
  const askPrivateB = (h: FamilyHarness, text: string, at?: Date): Promise<string | null> =>
    ask(h, text, {
      senderKey: 'private:u-b',
      sessionKey: FAMILY_SESSION_B,
      sender: 'u-b',
      ...(at === undefined ? {} : { at }),
    });
  const askGroup = (
    h: FamilyHarness,
    text: string,
    sender = 'u-b',
    at?: Date,
  ): Promise<string | null> =>
    ask(h, text, {
      senderKey: 'group:g1',
      sessionKey: FAMILY_GROUP_SESSION,
      sender,
      ...(at === undefined ? {} : { at }),
    });
  const exec = (
    h: FamilyHarness,
    toolId: string,
    args: Record<string, unknown> = {},
    overrides: FamilyExecOverrides = {},
  ): Promise<string | ToolOutcome> =>
    familyExec(h, packSpec, spec.moduleId, toolId, args, overrides);
  return {
    harness,
    ask,
    askPrivate,
    askPrivateB,
    askGroup,
    exec,
    invokePanel: (h, method, args = []) => familyInvokePanel(h, method, args),
    panel: (h, method, args = []) => {
      const invoke = h.world.webUi().invoke;
      if (invoke === undefined) throw new Error('壳没有面板 RPC');
      return invoke(spec.moduleId, method, args);
    },
    authorizeAndExec: (h, toolId, args, overrides = {}) =>
      familyAuthorizeAndExec(
        h,
        (id, innerArgs, innerOverrides) => exec(h, id, innerArgs, innerOverrides),
        toolId,
        args,
        overrides,
      ),
  };
}

/**
 * B/C 级工具的完整确认流程：先拿待确认请求，再经面板确认，最后换新 operationId 执行。
 * overrides.operationId 作为前缀，避开「operationId 已用于另一次调用」的去重拒绝。
 */
export async function familyAuthorizeAndExec(
  h: PackHarness,
  exec: (
    toolId: string,
    args: Record<string, unknown>,
    overrides: FamilyExecOverrides,
  ) => Promise<string | ToolOutcome>,
  toolId: string,
  args: Record<string, unknown>,
  overrides: FamilyExecOverrides = {},
): Promise<{ readonly before: string; readonly after: string }> {
  const prefix = overrides.operationId ?? `op-${toolId}-${(familyOperationSeq += 1)}`;
  const session = overrides.session ?? 'sess-a';
  const first = await exec(toolId, args, { ...overrides, operationId: `${prefix}-ask` });
  const pending = (await familyInvokePanel(h, 'pending')) as Array<{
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
  await familyInvokePanel(h, 'confirm', [request.id]);
  const second = await exec(toolId, args, { ...overrides, operationId: `${prefix}-do` });
  return { before: textOf(first), after: textOf(second) };
}
