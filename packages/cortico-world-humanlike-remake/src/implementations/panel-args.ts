/**
 * 面板 RPC 的参数校验：各家族面板、包管理面板与声明式面板共用这一份，不各抄一套。
 * 约定：参数不合法直接抛错，不静默夹取或忽略。
 */
import { formatScope, parseScope, type ScopeDescriptor } from 'humanlike-playbook-schema';
import { isRecord } from '../util.ts';
import { SCENE_NAMES, type SceneName } from './shared.ts';

export function noArgs(args: readonly unknown[], method: string): void {
  if (args.length !== 0) throw new Error(`${method} 不接受参数`);
}

/** 场景预设参数：只接受闭集里的名字。 */
export function sceneArg(value: unknown): SceneName {
  const scene = SCENE_NAMES.find((name) => name === value);
  if (scene === undefined) {
    throw new Error(`未知场景预设：${JSON.stringify(value)}（可用：${SCENE_NAMES.join('、')}）`);
  }
  return scene;
}

export function objectArg(value: unknown, method: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${method} 需要一个参数对象`);
  return value;
}

export function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  method: string,
): void {
  for (const key of Object.keys(record).sort()) {
    if (!allowed.includes(key)) throw new Error(`${method} 不认识参数：${key}`);
  }
}

export function requiredText(record: Record<string, unknown>, key: string): string {
  return textArg(record[key], key);
}

export function scopeArg(raw: unknown, packId: string): ScopeDescriptor {
  if (raw === undefined) return { pack: packId };
  const parsed = parseScope(raw);
  if (!parsed.ok) throw new Error(`作用域不合法：${parsed.reason}`);
  if (parsed.scope.pack !== packId) {
    throw new Error(`作用域属于包 ${parsed.scope.pack}，当前是 ${packId}：不跨包`);
  }
  return parsed.scope;
}

export function sameScope(a: ScopeDescriptor, b: ScopeDescriptor): boolean {
  return formatScope(a) === formatScope(b);
}

export function isPackLevelScope(scope: ScopeDescriptor): boolean {
  return scope.location === undefined && scope.session === undefined && scope.subject === undefined;
}

/** 写权与模块开关闸：what 是「状态」或「集合」，只影响拒绝文案。 */
export function requireWritable(
  env: {
    readonly writeBlocked: () => string | undefined;
    readonly moduleBlocked: (moduleId: string) => string | undefined;
  },
  moduleId: string,
  what: string,
): void {
  const blocked = env.writeBlocked();
  if (blocked !== undefined) throw new Error(`${what}操作被拒：${blocked}`);
  const disabled = env.moduleBlocked(moduleId);
  if (disabled !== undefined) {
    throw new Error(`${what}操作被拒：${disabled}。停用期间只保留只读查询，重新启用后再操作。`);
  }
}

/** 读档案：坏档或旧版时按调用方文案抛错，不静默当空档。 */
export function archiveDataOf<D>(
  archive: { readonly data: D; readonly discarded?: string },
  message: (discarded: string) => string,
): D {
  if (archive.discarded !== undefined) throw new Error(message(archive.discarded));
  return archive.data;
}

/** 写档案：先过写权闸，再由调用方落盘。 */
export function saveArchiveData(env: { readonly assertWritable: () => void }, write: () => void): void {
  env.assertWritable();
  write();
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
