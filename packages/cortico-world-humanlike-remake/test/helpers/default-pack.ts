/**
 * humanlike-default 的测试夹具：临时数据目录、假宿主、默认授权与包内往返调用。
 * 合成数据：不涉及真实用户、不联网、不读本机。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { ToolOutcome } from 'cortico/core/types.ts';
import { moduleSwitchKey, sessionScope } from '../../src/index.ts';
import type { HumanlikeRemakeSection } from '../../src/index.ts';
import { HumanlikeRemakeWorld } from '../../src/index.ts';
import type { Clock } from '../../src/clock.ts';
import type { FetchPort } from '../../src/registry.ts';
import { makeFakeHost } from './fake-host.ts';
import type { FakeHost } from './fake-host.ts';
import { writeSettings } from './grants.ts';
import { tempDir } from './pack.ts';
import { PACKAGE_DIR, ask, callExec, textOf } from './world.ts';

export const DEFAULT_PACK_ID = 'humanlike-default';
export const DEFAULT_PACK_VERSION = '0.1.0';
export const DEFAULT_PACK_DIR = join(PACKAGE_DIR, 'packs', DEFAULT_PACK_ID);

export const SESSION_A = 'sess-a';
export const SENDER_A = 'private:u-a';
export const GROUP_SESSION = 'sess-g';
export const GROUP_SENDER = 'group:g1';

/** 五个模块的只读工具：授予 A 级后模块即可挂载。 */
export const READ_TOOLS = [
  'affinity_lookup',
  'life_now',
  'together_recall',
  'mind_list',
  'pulse_now',
] as const;

/** 各模块提示词开头唯一的标记句；测试只按它判断「正文有没有进通道」。 */
export const MODULE_MARKERS: Readonly<Record<string, string>> = {
  affinity: '交情：',
  life: '作息：',
  together: '一起经历过的事：',
  mind: '惦记的事：',
  pulse: '精力、心境与重要日子：',
  voice: '口风：',
  feeling: '此刻的情绪：',
  clock: '时间感：',
  learn: '学到的词：',
  real: '看得见的事：',
};

export function assertInjected(note: string | null, module: string): void {
  const marker = MODULE_MARKERS[module];
  assert.ok(marker !== undefined, `未知模块：${module}`);
  assert.ok(note !== null, `${module}：本轮应有附注`);
  assert.ok(note.includes(marker), `${module} 的正文应进入附注：\n${note}`);
}

export function assertNotInjected(note: string | null, module: string): void {
  const marker = MODULE_MARKERS[module];
  assert.ok(marker !== undefined, `未知模块：${module}`);
  assert.ok(note === null || !note.includes(marker), `${module} 不应注入：\n${note ?? ''}`);
}

export interface DefaultHarness {
  readonly world: HumanlikeRemakeWorld;
  readonly cfg: HumanlikeRemakeSection;
  readonly host: FakeHost;
  readonly dataDir: string;
  readonly botDir: string;
  readonly settingsPath: string;
  readonly stateRoot: string;
}

export interface HarnessOptions {
  readonly modules?: Readonly<Record<string, boolean>>;
  /** 包面板非开关值（preset、rpBoost、customPrompt 等）；按默认包 id 存储。 */
  readonly packPanel?: Readonly<Record<string, unknown>>;
  readonly readTools?: readonly string[];
  readonly scopes?: readonly string[];
  readonly activePack?: string;
  /** 模拟卸载：指向一个没有 packs 的安装目录。 */
  readonly packageDir?: string;
  /** 注入时钟：实现拿到的 now 与授权过期都按它算，测试不依赖系统时间。 */
  readonly clock?: Clock;
  /** 注入网络端口：联网实现用它，测试不出网。 */
  readonly fetch?: FetchPort;
  readonly start?: boolean;
}

export function writeDefaultSettings(
  path: string,
  options: {
    readonly modules?: Readonly<Record<string, boolean>>;
    readonly packPanel?: Readonly<Record<string, unknown>>;
    readonly tools?: readonly string[];
    readonly scopes?: readonly string[];
  } = {},
  now?: Date,
): void {
  const scopes = options.scopes ?? [SESSION_A];
  const tools = options.tools ?? READ_TOOLS;
  // 模块开关在设置文件里按包分层：夹具收包内键，写盘时补上包 id。
  const modules =
    options.modules === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(options.modules).map(([key, enabled]) => [
            moduleSwitchKey(DEFAULT_PACK_ID, key),
            enabled,
          ]),
        );
  writeSettings(
    path,
    {
      grants: scopes.flatMap((scope) =>
        tools.map((toolId) => ({
          packId: DEFAULT_PACK_ID,
          packVersion: DEFAULT_PACK_VERSION,
          toolId,
          scope: sessionScope(scope),
          level: 'A' as const,
        })),
      ),
      ...(modules === undefined ? {} : { modules }),
      ...(options.packPanel === undefined ? {} : { panel: { [DEFAULT_PACK_ID]: options.packPanel } }),
    },
    now,
  );
}

/** 旧世界未启用：写权放行。 */
export function writeWritableGate(botDir: string): void {
  writeFileSync(join(botDir, 'config.json'), JSON.stringify({ worlds: { humanlike: { enabled: false } } }));
}

export async function harness(t: TestContext, options: HarnessOptions = {}): Promise<DefaultHarness> {
  const dataDir = tempDir('humanlike-default-');
  const botDir = tempDir('humanlike-default-bot-');
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(botDir, { recursive: true, force: true });
  });

  writeWritableGate(botDir);
  const settingsPath = join(dataDir, 'humanlike-remake', 'settings.json');
  writeDefaultSettings(
    settingsPath,
    {
      ...(options.modules === undefined ? {} : { modules: options.modules }),
      ...(options.packPanel === undefined ? {} : { packPanel: options.packPanel }),
      ...(options.readTools === undefined ? {} : { tools: options.readTools }),
      ...(options.scopes === undefined ? {} : { scopes: options.scopes }),
    },
    options.clock?.wallNow(),
  );

  const cfg: HumanlikeRemakeSection = {
    enabled: true,
    activePack: options.activePack ?? DEFAULT_PACK_ID,
    packsRoot: '',
  };
  const world = new HumanlikeRemakeWorld({
    cfg,
    botDir,
    dataDir,
    packageDir: options.packageDir ?? PACKAGE_DIR,
    timezone: 'UTC',
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  t.after(async () => {
    await world.stop();
  });
  const host = makeFakeHost();
  if (options.start !== false) await world.start(host);
  return {
    world,
    cfg,
    host,
    dataDir,
    botDir,
    settingsPath,
    stateRoot: join(dataDir, 'humanlike-remake', 'state'),
  };
}

/** 私聊来信：发言人可认。at 给信封时刻（闲置判定等需要）。 */
export const askPrivate = (
  h: DefaultHarness,
  text: string,
  meta: Record<string, unknown> = {},
  at?: Date,
): Promise<string | null> =>
  ask(h.host, text, {
    senderKey: SENDER_A,
    sessionKey: SESSION_A,
    meta: { sender: { openid: 'u-a' }, ...meta },
    ...(at === undefined ? {} : { ts: at.toISOString() }),
  });

/** 群聊来信：发言人可认，会话与发送者键都是群。 */
export const askGroup = (h: DefaultHarness, text: string): Promise<string | null> =>
  ask(h.host, text, {
    senderKey: GROUP_SENDER,
    sessionKey: GROUP_SESSION,
    meta: { sender: { openid: 'u-b' } },
  });

/** 认不出发言人的来信。 */
export const askUnknown = (h: DefaultHarness, text: string): Promise<string | null> =>
  ask(h.host, text, { senderKey: SENDER_A, sessionKey: SESSION_A });

export interface ExecOverrides {
  readonly operationId?: string;
  readonly session?: string;
}

export const execArgs = (
  moduleId: string,
  toolId: string,
  args: Record<string, unknown> = {},
  overrides: ExecOverrides = {},
): Record<string, unknown> => ({
  operationId: overrides.operationId ?? 'op-1',
  packVersion: DEFAULT_PACK_VERSION,
  moduleId,
  toolId,
  args,
});

export const exec = (
  h: DefaultHarness,
  moduleId: string,
  toolId: string,
  args: Record<string, unknown> = {},
  overrides: ExecOverrides = {},
): Promise<string | ToolOutcome> =>
  callExec(h.world, execArgs(moduleId, toolId, args, overrides), overrides.session ?? SESSION_A);

/** 面板 RPC：invoke 在类型上是可选的，缺了就说明这份 webUi 声明不完整。 */
export function invokePanel(h: DefaultHarness, method: string, args: unknown[] = []): Promise<unknown> {
  const invoke = h.world.webUi().invoke;
  if (invoke === undefined) throw new Error('壳没有面板 RPC');
  return invoke('authorization', method, args);
}

/**
 * B 级写工具的完整确认流程：先拿到待确认请求，再经面板确认，最后换新 operationId 执行。
 * 返回第一次（未授权）与第二次（已授权）的回执正文。
 * overrides.operationId 作为前缀：同一模块在同一测试里走两次流程时，用不同前缀避开
 * 「operationId 已用于另一次调用」的去重拒绝。
 */
export async function authorizeAndExec(
  h: DefaultHarness,
  moduleId: string,
  toolId: string,
  args: Record<string, unknown>,
  overrides: ExecOverrides = {},
): Promise<{ readonly before: string; readonly after: string }> {
  const prefix = overrides.operationId ?? `op-${moduleId}`;
  const first = await exec(h, moduleId, toolId, args, { ...overrides, operationId: `${prefix}-ask` });
  const pending = (await invokePanel(h, 'pending')) as Array<{ id: string; tool: { toolId: string } }>;
  const request = pending.find((item) => item.tool.toolId === toolId);
  if (request === undefined) throw new Error(`没有 ${toolId} 的待确认请求：${textOf(first)}`);
  await invokePanel(h, 'confirm', [request.id]);
  const second = await exec(h, moduleId, toolId, args, { ...overrides, operationId: `${prefix}-do` });
  return { before: textOf(first), after: textOf(second) };
}

/** 一个没有 packs 的安装目录：模拟包被卸载。 */
export function emptyPackageDir(root: string): string {
  const dir = join(root, 'empty-package');
  mkdirSync(dir, { recursive: true });
  return dir;
}
