/**
 * 面板 RPC 的参数校验：memory 与 social 面板共用这一份，不各抄一套。
 * 约定：参数不合法直接抛错，不静默夹取或忽略。
 */

export function noArgs(args: unknown[], method: string): void {
  if (args.length !== 0) throw new Error(`${method} 不接受参数`);
}

export function textArg(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${what} 必须是非空字符串`);
  return value.trim();
}

export function numberArg(value: unknown, what: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${what} 必须是数字`);
  if (value < min || value > max) throw new Error(`${what} 必须在 ${min}–${max} 之间`);
  return value;
}

export function intArg(value: unknown, what: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`${what} 必须是整数`);
  if (value < min || value > max) throw new Error(`${what} 必须在 ${min}–${max} 之间`);
  return value;
}

export function boolArg(value: unknown, what: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${what} 必须是布尔值`);
  return value;
}

/** 枚举参数：只接受列出的值；allowEmpty 时接受空串表示「不过滤」。 */
export function enumArg<T extends string>(
  value: unknown,
  allowed: readonly T[],
  what: string,
  options: { readonly allowEmpty?: boolean } = {},
): T | '' {
  const text = textArg(value, what);
  if (options.allowEmpty === true && text === '') return '';
  const found = allowed.find((item) => item === text);
  if (found === undefined) throw new Error(`未知${what}：${text}（可用：${allowed.join('、')}）`);
  return found;
}
