/** 工坊测试脚手架：world.test.ts 与 preview.test.ts 共用，不各写一份。 */
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ToolCallContext, ToolDef, ToolOutcome } from 'cortico/core/types.ts';
import { HumanlikeWorkshopWorld } from '../../src/index.ts';
import type { DeveloperSecrets, IdentityOptions } from '../../src/index.ts';
import type { MixModelPort } from '../../src/mix-assist.ts';
import {
  HUMANLIKE_WORKSHOP_LOGIN_DEFAULTS,
  type HumanlikeWorkshopLoginSection,
  type LoginRuntimeOptions,
} from '../../src/login/index.ts';
import { makeFakeHost, noopLogger } from './fake-host.ts';
import { tempDir } from './draft.ts';

export interface Harness {
  readonly world: HumanlikeWorkshopWorld;
  readonly dataDir: string;
  readonly draftsRoot: string;
}

export interface HarnessOptions {
  enabled?: boolean;
  draftsRoot?: string;
  /** 绝对路径白名单（worlds.humanlike-workshop.allowedRoots）；省略 = 只允许数据目录。 */
  allowedRoots?: string[];
  /** 制作者身份；默认给一个测试用 handle，空字符串用来测「未填写」。 */
  author?: string;
  /** 身份推导的来源覆盖：测试不读真实的家目录与仓库配置。 */
  identity?: IdentityOptions;
  /** 账户登录配置；省略 = 默认全关。 */
  login?: Partial<HumanlikeWorkshopLoginSection>;
  /** 登录的假 fetch、时钟与 secret 读取入口。 */
  loginRuntime?: LoginRuntimeOptions;
  /** 开发者模式的密钥端口（默认没有：签名入口应明确拒绝）。 */
  secrets?: DeveloperSecrets;
  /** 宿主提供、明确授权的模型端口（#127 四步闸；默认没有：全程手工路径）。 */
  model?: MixModelPort;
}

export async function harness(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
  const dataDir = tempDir('humanlike-workshop-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const world = new HumanlikeWorkshopWorld({
    cfg: {
      enabled: options.enabled ?? true,
      draftsRoot: options.draftsRoot ?? '',
      // 测试夹具的临时目录都在系统临时目录下；白名单相关的用例自己覆盖这个值。
      allowedRoots: (options.allowedRoots ?? [tmpdir()]).join(delimiter),
      author: options.author ?? 'workshop-tester',
      login: { ...HUMANLIKE_WORKSHOP_LOGIN_DEFAULTS, ...options.login },
    },
    dataDir,
    ...(options.identity === undefined ? {} : { identity: options.identity }),
    ...(options.loginRuntime === undefined ? {} : { login: options.loginRuntime }),
    ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
    ...(options.model === undefined ? {} : { model: options.model }),
  });
  t.after(async () => {
    await world.stop();
  });
  await world.start(makeFakeHost());
  return { world, dataDir, draftsRoot: join(dataDir, 'humanlike-workshop', 'drafts') };
}

export const callContext = (overrides: Partial<ToolCallContext> = {}): ToolCallContext => ({
  role: 'sess-1',
  log: noopLogger,
  ...overrides,
});

export function tool(world: HumanlikeWorkshopWorld, name: string): ToolDef {
  const found = world.tools().find((item) => item.name === name);
  assert.ok(found, `工具 ${name} 不存在`);
  return found;
}

export async function call(
  world: HumanlikeWorkshopWorld,
  name: string,
  args: Record<string, unknown> = {},
  ctx: ToolCallContext = callContext(),
): Promise<string | ToolOutcome> {
  return tool(world, name).handler(args, ctx);
}

export const textOf = (outcome: string | ToolOutcome): string =>
  typeof outcome === 'string' ? outcome : outcome.text;

export const isFailed = (outcome: string | ToolOutcome): boolean =>
  typeof outcome !== 'string' && outcome.failed === true;
