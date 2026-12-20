/**
 * 工具参数校验：共享包的 checkToolArgs 是唯一实现（#54）。
 *
 * 两种声明形状都支持：
 * 1. JSON Schema 形状（有 properties）：核 required、已声明属性的类型与未知键。
 * 2. 共享样例的扁平类型表（{term: string}）：每个键都必填，核类型与未知键。
 *
 * 声明式工具的 input 在加载期已由共享校验器收窄成 checkArgs 能执行的子集；
 * 这里对两种工具用同一个运行时检查，不另写一份。
 */
import { checkToolArgs } from 'humanlike-playbook-schema';

/**
 * 面板 RPC 的单字符串参数：数量、类型与非空都在这里判，不各写一份。
 * what 是参数的人读名（eventKey、id 或授权键……）。
 */
export function oneStringArg(args: readonly unknown[], method: string, what: string): string {
  if (args.length !== 1) throw new Error(`${method} 只接受一个参数（${what}）`);
  const value = args[0];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${method} 的 ${what} 必须是非空字符串`);
  }
  return value.trim();
}

/** 一个工具条目的参数检查：input 是实现绑定的自由 schema 或声明式工具的子集 schema。 */
export function checkArgs(
  tool: { readonly input?: unknown },
  args: Record<string, unknown>,
): string | undefined {
  return checkToolArgs(tool.input, args);
}
