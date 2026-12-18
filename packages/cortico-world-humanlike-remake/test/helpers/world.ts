/**
 * 壳测试的共用脚手架：包根、工具调用、结果读取、来信推送与延迟附注消费。
 * world.test 与 idiom-pack.test 共用这一份，不各抄一套。
 */
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolCallContext, ToolDef, ToolOutcome } from 'cortico/core/types.ts';
import { TOOL_EXEC, TOOL_LIST } from '../../src/world.ts';
import type { HumanlikeRemakeWorld } from '../../src/world.ts';
import { noopLogger, type FakeHost } from './fake-host.ts';

/** 壳包根：test/helpers/ 往上两级；全包只写这一份。 */
export const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 测试推入的来信来源；度量脚本据此把「脚本推的」与「世界自己推的」分开。 */
export const TEST_EVENT_SOURCE = 'test';

export const callContext = (role = 'sess-1'): ToolCallContext => ({ role, log: noopLogger });

export function tool(world: HumanlikeRemakeWorld, name: string): ToolDef {
  const found = world.tools().find((item) => item.name === name);
  assert.ok(found, `工具 ${name} 不存在`);
  return found;
}

export const callList = async (world: HumanlikeRemakeWorld, role = 'sess-1'): Promise<string | ToolOutcome> =>
  tool(world, TOOL_LIST).handler({}, callContext(role));

/** exec 的调用选项：signal 模拟宿主超时/放弃。 */
export interface ExecOptions {
  readonly signal?: AbortSignal;
}

export const callExec = async (
  world: HumanlikeRemakeWorld,
  args: Record<string, unknown>,
  role = 'sess-1',
  options: ExecOptions = {},
): Promise<string | ToolOutcome> =>
  tool(world, TOOL_EXEC).handler(args, {
    ...callContext(role),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

export const textOf = (outcome: string | ToolOutcome): string =>
  typeof outcome === 'string' ? outcome : outcome.text;

export const isFailed = (outcome: string | ToolOutcome): boolean =>
  typeof outcome !== 'string' && outcome.failed === true;

export interface PushOptions {
  readonly meta?: Record<string, unknown>;
  readonly senderKey?: string;
  /** 写进 meta.sessionKey；宿主没有事件到 session 的映射，测试用它标明归属。 */
  readonly sessionKey?: string;
  /** 信封时刻；缺省用 epoch 0（多数测试不关心时间，闲置判定需要时显式给）。 */
  readonly ts?: string;
  /** 随来信的附件引用（测试只给已落库句柄，不造字节）。 */
  readonly blobs?: ReadonlyArray<{ handle: string; mime: string; name?: string; fallbackText: string }>;
}

/** 推一封真正进上下文的新来信。 */
export async function pushIncoming(host: FakeHost, text: string, options: PushOptions = {}): Promise<void> {
  const meta = {
    ...options.meta,
    ...(options.sessionKey === undefined ? {} : { sessionKey: options.sessionKey }),
  };
  const base = {
    type: 'test.message',
    ts: options.ts ?? new Date(0).toISOString(),
    source: TEST_EVENT_SOURCE,
    text,
    ...(options.senderKey === undefined ? {} : { senderKey: options.senderKey }),
    ...(Object.keys(meta).length === 0 ? {} : { meta }),
  };
  // 附件已是落库引用（含 MIME）：走 pushBlobEvent，不把 BlobRef 硬塞进 BlobInput。
  if (options.blobs === undefined) await host.pushEvent(base);
  else await host.pushBlobEvent({ ...base, blobs: options.blobs });
}

/** 推一封来信并渲染下一条附注；没有命中时返回 null。 */
export async function ask(host: FakeHost, text: string, options: PushOptions = {}): Promise<string | null> {
  await pushIncoming(host, text, options);
  const rendered = await host.renderNext();
  return rendered ?? null;
}

/** 停掉世界后把队列里作废的附注项消费掉：作废项渲染成 null 且不再续挂。 */
export async function drainStale(host: FakeHost): Promise<void> {
  for (let guard = 0; guard < 8; guard += 1) {
    const next = await host.renderNext();
    if (next === undefined) return;
  }
}
