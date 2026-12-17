/**
 * A 级授权台账：键 = 包 id + 包版本 + 工具 id + 范围 + 级别，范围带会话 id。
 * 设置文件是持久版本，内存里一份索引；每次判定前由调用方 refresh() 一次。
 * 文件坏/读不了 → 台账为空并记错误（fail-closed：判定一律不授权）。
 */
import { readJsonFile, writeJsonFile } from './io.ts';
import { isRecord } from './util.ts';

export const AUTH_LEVEL = 'A' as const;

/** A 级授权的上限：24 小时。 */
export const A_LEVEL_TTL_MS = 24 * 60 * 60 * 1000;

export interface AuthorizationScope {
  readonly packId: string;
  readonly packVersion: string;
  readonly toolId: string;
  /** A 级为 session:<会话 id>；会话结束即不匹配。 */
  readonly scope: string;
  readonly level: typeof AUTH_LEVEL;
}

export interface AuthorizationGrant extends AuthorizationScope {
  readonly key: string;
  readonly grantedAt: string;
  readonly expiresAt: string;
}

/** 授权键 = 包 id + 包版本 + 工具 id + 范围 + 级别。 */
export function authorizationKey(parts: AuthorizationScope): string {
  return [parts.packId, parts.packVersion, parts.toolId, parts.scope, parts.level].join('|');
}

/**
 * 设置文件的产品形状。测试与夹具从这里派生，不另抄一份字段名。
 * version 是文件格式版本；modules 缺失按启用。
 */
export interface ShellSettingsFile {
  version: 1;
  authorizedTools: AuthorizationGrant[];
  /** 面板键 → 是否启用；本票没有面板写入入口，但读侧先接好。 */
  modules?: Record<string, boolean>;
}

/** 写台账前的守卫：返回原因即拒写（写权不在本世界时由壳传入）。 */
export type LedgerWriteGuard = () => string | undefined;

export class AuthorizationLedger {
  private readonly path: string;
  private readonly guard: LedgerWriteGuard;
  private entries = new Map<string, AuthorizationGrant>();
  private modules: Record<string, boolean> = {};
  private lastError: string | undefined;

  constructor(settingsPath: string, guard: LedgerWriteGuard) {
    this.path = settingsPath;
    this.guard = guard;
    this.refresh();
  }

  error(): string | undefined {
    return this.lastError;
  }

  count(): number {
    return this.entries.size;
  }

  /**
   * 每次判定前重读文件：面板撤销或过期在外面改了文件也能立即生效。
   * 读入时也核 TTL：expiresAt 超过 now+24h 的记录一律失效，而不是被反复读取续期。
   */
  refresh(now: Date = new Date()): void {
    this.lastError = undefined;
    const read = readJsonFile(this.path);
    if (!read.ok) {
      this.entries = new Map();
      this.modules = {};
      if (!read.missing) this.lastError = `授权台账不可读：${read.reason}`;
      return;
    }

    const parsed = read.value;
    const list = isRecord(parsed) ? parsed['authorizedTools'] : undefined;
    if (!Array.isArray(list)) {
      this.entries = new Map();
      this.modules = {};
      this.lastError = '授权台账不是合法设置文件：authorizedTools 必须是数组';
      return;
    }

    const nowMs = now.getTime();
    const next = new Map<string, AuthorizationGrant>();
    for (const item of list) {
      if (!isRecord(item)) continue;
      const grant = item as unknown as AuthorizationGrant;
      if (
        typeof grant.key !== 'string' ||
        typeof grant.scope !== 'string' ||
        typeof grant.expiresAt !== 'string'
      ) {
        continue;
      }
      const expires = Date.parse(grant.expiresAt);
      // 读入时核上限：超过 now+24h 的记录直接失效，不因反复读取被续期。
      // 已过期的记录留给 isAuthorized/hasAnyValidGrant 按调用时刻判定。
      if (!Number.isFinite(expires) || expires > nowMs + A_LEVEL_TTL_MS) continue;
      next.set(grant.key, grant);
    }
    this.entries = next;

    const modules: Record<string, boolean> = {};
    const rawModules = isRecord(parsed) ? parsed['modules'] : undefined;
    if (isRecord(rawModules)) {
      for (const [key, value] of Object.entries(rawModules)) {
        if (typeof value === 'boolean') modules[key] = value;
      }
    }
    this.modules = modules;
  }

  /** 面板键是否被显式停用；缺失按启用。 */
  isModuleDisabled(panelKey: string): boolean {
    return this.modules[panelKey] === false;
  }

  /** 内存里的当前记录；调用方先 refresh()。 */
  isAuthorized(parts: AuthorizationScope, now: Date = new Date()): boolean {
    const grant = this.entries.get(authorizationKey(parts));
    if (grant === undefined) return false;
    if (grant.scope !== parts.scope) return false;
    const expires = Date.parse(grant.expiresAt);
    return Number.isFinite(expires) && expires > now.getTime();
  }

  /**
   * 任一范围里的有效授权。静态前缀没有会话上下文，只能用它做保守判断：
   * 某个工具从未被授权过时，绑定它的模块不进前缀。
   */
  hasAnyValidGrant(packId: string, packVersion: string, toolId: string, now: Date = new Date()): boolean {
    for (const grant of this.entries.values()) {
      if (grant.packId !== packId || grant.packVersion !== packVersion || grant.toolId !== toolId) continue;
      const expires = Date.parse(grant.expiresAt);
      if (Number.isFinite(expires) && expires > now.getTime()) return true;
    }
    return false;
  }

  /** 记账并落盘；本票没有面板入口（#8 才做确认），测试与后续面板共用。 */
  grant(parts: AuthorizationScope, now: Date = new Date(), ttlMs: number = A_LEVEL_TTL_MS): AuthorizationGrant {
    this.refresh(now);
    if (this.lastError !== undefined) throw new Error(this.lastError);
    this.assertWritable();
    const grant: AuthorizationGrant = {
      ...parts,
      key: authorizationKey(parts),
      grantedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + Math.min(ttlMs, A_LEVEL_TTL_MS)).toISOString(),
    };
    this.entries.set(grant.key, grant);
    this.write();
    return grant;
  }

  revoke(key: string): void {
    this.refresh();
    if (this.lastError !== undefined) throw new Error(this.lastError);
    this.assertWritable();
    this.entries.delete(key);
    this.write();
  }

  /**
   * 台账落盘也是写点：写权不在本世界时拒绝落盘。
   * 调用前刚跑过 refresh()，内存索引已经按文件重读；这里只挡写入，不承诺内存不变。
   */
  private assertWritable(): void {
    const blocked = this.guard();
    if (blocked !== undefined) throw new Error(`写授权台账被拒：${blocked}`);
  }

  private write(): void {
    const body: ShellSettingsFile = {
      version: 1,
      authorizedTools: [...this.entries.values()],
      ...(Object.keys(this.modules).length === 0 ? {} : { modules: this.modules }),
    };
    writeJsonFile(this.path, body);
  }
}
