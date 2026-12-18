/**
 * 工具参数校验：两种声明形状都支持。
 *
 * 1. JSON Schema 形状（有 properties）：核 required、已声明属性的类型与未知键。
 * 2. 共享样例的扁平类型表（{term: string}）：每个键都必填，核类型与未知键。
 *
 * 一律用 Object.hasOwn，不用 in：args 是普通对象，in 会把原型链上的
 * toString / constructor 当成已声明字段。
 */
import type { ToolBinding } from 'humanlike-playbook-schema';
import { isRecord } from './util.ts';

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

const TYPE_CHECKS: Record<string, (value: unknown) => boolean> = {
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  integer: (value) => typeof value === 'number' && Number.isInteger(value),
  boolean: (value) => typeof value === 'boolean',
  object: (value) => isRecord(value),
  array: (value) => Array.isArray(value),
  null: (value) => value === null,
};

/** 类型名可以是 'string' 或 'string|null' 这样的联合；未知类型名不拦，交给实现。 */
function matchesType(value: unknown, spec: string): boolean {
  const names = spec
    .split('|')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  if (names.length === 0) return true;
  return names.some((name) => {
    const check = TYPE_CHECKS[name];
    return check === undefined ? true : check(value);
  });
}

function typeSpecOf(property: unknown): string | undefined {
  if (!isRecord(property)) return undefined;
  const type = property['type'];
  if (typeof type === 'string') return type;
  if (Array.isArray(type)) {
    const names = type.filter((item): item is string => typeof item === 'string');
    return names.length === 0 ? undefined : names.join('|');
  }
  return undefined;
}

export function checkArgs(binding: ToolBinding, args: Record<string, unknown>): string | undefined {
  const input = binding.input;
  if (!isRecord(input)) return undefined;

  const properties = isRecord(input['properties']) ? input['properties'] : undefined;
  if (properties !== undefined) {
    const required = input['required'];
    if (Array.isArray(required)) {
      for (const key of required) {
        if (typeof key === 'string' && !Object.hasOwn(args, key)) return `args 缺少必填字段：${key}`;
      }
    }
    for (const key of Object.keys(args)) {
      if (!Object.hasOwn(properties, key)) {
        // 未知键默认拒绝；声明 additionalProperties: true 才放行。
        if (input['additionalProperties'] !== true) return `args 含未声明字段：${key}`;
        continue;
      }
      const spec = typeSpecOf(properties[key]);
      if (spec !== undefined && !matchesType(args[key], spec)) return `args.${key} 类型应为 ${spec}`;
    }
    return undefined;
  }

  // 扁平类型表：{term: string}
  for (const [key, spec] of Object.entries(input)) {
    if (typeof spec !== 'string') continue;
    if (!Object.hasOwn(args, key)) return `args 缺少必填字段：${key}`;
    if (!matchesType(args[key], spec)) return `args.${key} 类型应为 ${spec}`;
  }
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(input, key)) return `args 含未声明字段：${key}`;
  }
  return undefined;
}
