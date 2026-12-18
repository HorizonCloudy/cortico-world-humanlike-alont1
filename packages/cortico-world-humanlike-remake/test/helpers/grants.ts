/**
 * 授权夹具的唯一来源：授权记录与设置文件都从这里派生。
 * 包 id/版本、工具、级别、范围与时间全部参数化，测试不各抄一份字段名或拼接规则。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  authorizationKey,
  sessionScope,
  type AuthLevel,
  type AuthorizationGrant,
  type AuthorizationScope,
  type ShellSettingsFile,
} from '../../src/index.ts';

export interface GrantSeed {
  readonly packId?: string;
  readonly packVersion?: string;
  readonly toolId?: string;
  readonly moduleId?: string;
  readonly scope?: AuthorizationScope;
  readonly level?: AuthLevel;
  readonly grantedAt?: Date;
  readonly expiresAt?: Date;
  readonly ttlMs?: number;
  readonly enablementId?: string;
  readonly grantedAtMonoMs?: number;
}

/** 一条授权记录；缺省是 test-pack@0.1.0 的 A 级会话授权。 */
export function seedGrant(seed: GrantSeed = {}, now: Date = new Date()): AuthorizationGrant {
  const grantedAt = seed.grantedAt ?? now;
  const level = seed.level ?? 'A';
  const tool = {
    pack: { id: seed.packId ?? 'test-pack', version: seed.packVersion ?? '0.1.0' },
    toolId: seed.toolId ?? 'lookup_local',
    ...(seed.moduleId === undefined ? {} : { moduleId: seed.moduleId }),
  };
  const scope = seed.scope ?? sessionScope('sess-1');
  const parts = { tool, scope, level };
  return {
    ...parts,
    key: authorizationKey(parts),
    grantedAt: grantedAt.toISOString(),
    expiresAt: (seed.expiresAt ?? new Date(grantedAt.getTime() + (seed.ttlMs ?? 60 * 60 * 1000))).toISOString(),
    ...(seed.ttlMs === undefined ? {} : { ttlMs: seed.ttlMs }),
    ...(seed.enablementId === undefined ? {} : { enablementId: seed.enablementId }),
    ...(seed.grantedAtMonoMs === undefined ? {} : { grantedAtMonoMs: seed.grantedAtMonoMs }),
  };
}

export interface SettingsSeed {
  readonly grants?: readonly GrantSeed[];
  readonly modules?: Readonly<Record<string, boolean>>;
  /** 包 id → 面板非开关值（预设、rpBoost 等）。 */
  readonly panel?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

/** 设置文件的产品形状；测试与夹具都从 ShellSettingsFile 派生。 */
export function settingsBody(seed: SettingsSeed = {}, now: Date = new Date()): ShellSettingsFile {
  const panel =
    seed.panel === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(seed.panel).map(([packId, values]) => [packId, { ...values }]),
        );
  return {
    version: 1,
    authorizedTools: (seed.grants ?? []).map((grant) => seedGrant(grant, now)),
    ...(seed.modules === undefined ? {} : { modules: seed.modules }),
    ...(panel === undefined ? {} : { panel }),
  };
}

/** 写设置文件；目录不存在时创建。 */
export function writeSettings(path: string, seed: SettingsSeed = {}, now: Date = new Date()): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(settingsBody(seed, now)));
}
