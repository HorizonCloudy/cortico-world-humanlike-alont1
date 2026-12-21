/**
 * 主动联系面板 RPC：状态、待发意图、历史与用户反馈。
 *
 * 反馈只从这里进：确认/婉拒是用户动作，模型文本不能改退避计数。
 * 写方法先过写权闸（env.assertWritable），调度器内部再复读一次。
 * 台账读不了时查询直接抛错，不返回空列表冒充「没有记录」。
 *
 * 约定：读方法失败抛错；写方法（feedback / cancel）返回 `{ok, text}`，
 * 由面板按 ok 显示成功或错误，不把业务失败伪装成成功。
 */
import { oneStringArg } from '../args.ts';
import type { ProactiveScheduler } from './scheduler.ts';

/** 面板 id；world.ts 的 webUi 声明与 webui/client.js 共用。 */
export const PROACTIVE_PANEL = 'proactive';

export interface ProactivePanelEnvironment {
  /** 写权不在本世界时抛错。 */
  assertWritable(): void;
}

interface ProactiveMethod {
  /** 是否写：true 时先过写权闸。 */
  readonly write: boolean;
  run(scheduler: ProactiveScheduler, env: ProactivePanelEnvironment, args: unknown[]): unknown;
}

const noArgs = (args: unknown[], method: string): void => {
  if (args.length !== 0) throw new Error(`${method} 不接受参数`);
};

const METHODS: Readonly<Record<string, ProactiveMethod>> = {
  state: {
    write: false,
    run: (scheduler, _env, args) => {
      noArgs(args, 'state');
      return scheduler.status();
    },
  },
  pending: {
    write: false,
    run: (scheduler, _env, args) => {
      noArgs(args, 'pending');
      return scheduler.pending();
    },
  },
  history: {
    write: false,
    run: (scheduler, _env, args) => {
      if (args.length > 1) throw new Error('history 只接受一个可选参数 limit');
      if (args.length === 0) return scheduler.history(20);
      const value = args[0];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100) {
        throw new Error('history 的 limit 必须是 1–100 的整数');
      }
      return scheduler.history(value);
    },
  },
  feedback: {
    write: true,
    run: (scheduler, _env, args) => {
      if (args.length !== 2) throw new Error('feedback 接受 eventKey 与 accepted 两个参数');
      const eventKey = oneStringArg([args[0]], 'feedback', 'eventKey');
      const accepted = args[1];
      if (typeof accepted !== 'boolean') throw new Error('feedback 的 accepted 必须是布尔值');
      return scheduler.feedback(eventKey, accepted);
    },
  },
  cancel: {
    write: true,
    run: (scheduler, _env, args) => scheduler.cancel(oneStringArg(args, 'cancel', 'eventKey')),
  },
};

/** 主动联系面板方法名；装订台的转发允许表与测试都从这里取。 */
export const PROACTIVE_PANEL_METHODS: readonly string[] = Object.keys(METHODS);

export function invokeProactive(
  scheduler: ProactiveScheduler,
  env: ProactivePanelEnvironment,
  method: string,
  args: unknown[],
): unknown {
  const entry = METHODS[method];
  if (entry === undefined) throw new Error(`未知方法：${method}`);
  if (entry.write) env.assertWritable();
  return entry.run(scheduler, env, args);
}
