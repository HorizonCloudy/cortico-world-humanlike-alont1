/**
 * 同进程版本登记：两个 World 各自在模块加载时写一条，preflight 读全表判断能否同时启用。
 *
 * 为什么走 globalThis：扩展之间没有共享模块实例，同进程的全局槽是唯一公共面
 * （同进程、无沙箱）。键用 Symbol.for，两份包副本拿到同一个槽。
 *
 * 登记只增不减：ESM 模块无法卸载。同一 worldId 再加载时覆盖旧记录（最后加载的那份说了算），
 * 其它 worldId 的记录保留。preflight 只对 packageVersion 或 schemaVersion 与自己的不一致的
 * 其它 World 报错（fail-closed）；自己 worldId 的记录不参与判断，避免陈旧记录把重载误判成冲突。
 */
import { readFileSync } from 'node:fs';

export interface WorldVersionRecord {
  readonly worldId: string;
  readonly packageVersion: string;
  readonly schemaVersion: number;
}

const REGISTRY_KEY = Symbol.for('cortico.humanlike.world-versions');

/** 进程级登记表。返回的是活的 Map：测试可以清空，生产代码只经下面两个函数读写。 */
export function worldVersionRegistry(): Map<string, WorldVersionRecord> {
  const slot = globalThis as { [key: symbol]: unknown };
  const found = slot[REGISTRY_KEY];
  if (found instanceof Map) return found as Map<string, WorldVersionRecord>;
  const created = new Map<string, WorldVersionRecord>();
  slot[REGISTRY_KEY] = created;
  return created;
}

/** 模块加载时调用。同一 worldId 覆盖旧记录，返回写进去的那条。 */
export function registerWorldVersion(record: WorldVersionRecord): WorldVersionRecord {
  worldVersionRegistry().set(record.worldId, record);
  return record;
}

/**
 * 包版本从包自己的 package.json 读：src/<模块>.ts 与打包产物 dist/index.js
 * 往上都是包根，`../package.json` 两处都成立。
 */
export function packageVersionOf(metaUrl: string = import.meta.url): string {
  const url = new URL('../package.json', metaUrl);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(url, 'utf8'));
  } catch (error) {
    throw new Error(`读不到包版本（${url.href}）：${error instanceof Error ? error.message : String(error)}`);
  }
  const version = (parsed as { version?: unknown } | null)?.version;
  if (typeof version !== 'string' || version === '') {
    throw new Error(`包版本为空或不是字符串（${url.href}）`);
  }
  return version;
}

export interface WorldVersionConflict {
  readonly self: WorldVersionRecord;
  readonly others: readonly WorldVersionRecord[];
  /** 给操作者看的完整文案：两个包版本、schema 版本与下一步。 */
  readonly message: string;
}

/** 与进程里其它 World 的登记比对；有冲突时返回可读文案。 */
export function versionConflict(self: WorldVersionRecord): WorldVersionConflict | undefined {
  const others = [...worldVersionRegistry().values()].filter(
    (other) =>
      other.worldId !== self.worldId &&
      (other.packageVersion !== self.packageVersion || other.schemaVersion !== self.schemaVersion),
  );
  if (others.length === 0) return undefined;
  return { self, others, message: conflictMessage(self, others) };
}

const formatVersion = (record: WorldVersionRecord): string =>
  `${record.worldId} ${record.packageVersion}（schema ${record.schemaVersion}）`;

function conflictMessage(self: WorldVersionRecord, others: readonly WorldVersionRecord[]): string {
  return (
    `人味 World 版本不一致：${formatVersion(self)} 与 ${others.map(formatVersion).join('、')} 不能同时启用。` +
    '两个 World 共享同一份 Playbook schema，必须来自同一版本：请把两个扩展都升级到同一版本（或只启用其中一个），再重启 Cortico。'
  );
}
