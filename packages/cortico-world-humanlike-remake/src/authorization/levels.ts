/**
 * 授权级别的唯一策略表与权限→级别映射。
 *
 * 判定处只查表，不再散落 `level === 'A'` 这样的分支：
 * - rank：比较宽严（maxLevel 用）。
 * - ttlMs：该级授权的最长有效期；读入与写入都按它封顶。
 * - pendingTtlMs：待确认请求本身的寿命。
 * - scopeKind：授权范围的种类（会话 / 启用期）。
 * - standing：是否免重问（A、B 常驻；C 是单次令牌）。
 * - purpose：一句人话，用在待确认理由与拒绝文案里。
 *
 * 权限名 → 级别也在这里：只有一张前缀表，表里没有的一律最严（C）。
 */
import type { ImplementationInfo } from 'humanlike-playbook-schema';

export type AuthLevel = 'A' | 'B' | 'C';

export const isAuthLevel = (value: unknown): value is AuthLevel =>
  value === 'A' || value === 'B' || value === 'C';

interface LevelPolicy {
  readonly rank: number;
  readonly ttlMs: number;
  readonly pendingTtlMs: number;
  readonly scopeKind: 'session' | 'enablement';
  readonly standing: boolean;
  /** 跨宿主重启/新启用期是否仍有效（只有 A：范围是会话）。 */
  readonly survivesRestart: boolean;
  /** 面板能否直接授予（只有 A；B/C 必须走待确认）。 */
  readonly panelGrant: boolean;
  readonly purpose: string;
}

const MINUTE = 60 * 1000;

export const LEVEL_POLICY: Readonly<Record<AuthLevel, LevelPolicy>> = {
  A: {
    rank: 0,
    ttlMs: 24 * 60 * MINUTE,
    pendingTtlMs: 60 * MINUTE,
    scopeKind: 'session',
    standing: true,
    survivesRestart: true,
    panelGrant: true,
    purpose: '只读当前会话、当前发言人或当前包作用域',
  },
  B: {
    rank: 1,
    ttlMs: 8 * 60 * MINUTE,
    pendingTtlMs: 60 * MINUTE,
    scopeKind: 'enablement',
    standing: true,
    survivesRestart: false,
    panelGrant: false,
    purpose: '写自身状态、联网查询或主动联系',
  },
  C: {
    rank: 2,
    ttlMs: 15 * MINUTE,
    pendingTtlMs: 15 * MINUTE,
    scopeKind: 'session',
    standing: false,
    survivesRestart: false,
    panelGrant: false,
    purpose: '本机窗口/进程、跨会话或他人数据、对外发送或删除',
  },
};

/** 级别 → 一句人话。 */
export function levelPurpose(level: AuthLevel): string {
  return LEVEL_POLICY[level].purpose;
}

/**
 * 一组级别里最宽的那个。空集没有「最宽」可言：返回最严的 C，
 * 而不是默认 A（那是 fail-open）。
 */
export function maxLevel(levels: Iterable<AuthLevel>): AuthLevel {
  let result: AuthLevel | undefined;
  for (const level of levels) {
    if (result === undefined || LEVEL_POLICY[level].rank > LEVEL_POLICY[result].rank) result = level;
  }
  return result ?? 'C';
}

/**
 * 权限名 → 授权级别。名字是宿主能力面的稳定标识；表里没有的一律 C（最严）。
 * 只维护一张前缀表：精确名若需要与同族不同，写成更长、更具体的前缀即可。
 */
const PERMISSION_LEVELS: ReadonlyArray<readonly [string, AuthLevel]> = [
  ['dictionary.', 'A'],
  ['session.read', 'A'],
  ['state.write', 'B'],
  // 凭据读取（#124）：凭据交给声明模块的受审代码属敏感读，按「写自身状态」定 B
  // （授权面板确认一次，启用期内有效，撤销即失效）。
  ['credential.read', 'B'],
  // 数据集合（#60）：读当前范围是 A；写本模块的表是 B；删行 / 清空走最严 C。
  ['collection.read', 'A'],
  ['collection.write', 'B'],
  ['collection.delete', 'C'],
  // 声明式规则的 expression 动作（#53）：只把文本写进本模块的提示通道或工具回执，
  // 不碰持久状态、不发消息、不调模型。按「写自身状态」定 B，不按只读定 A。
  ['prompt.inject', 'B'],
  // 模块事件（#57）：发出事件会触发别的模块的动作；接收方动作各自另有权限核对。
  ['event.emit', 'B'],
  ['network.', 'B'],
  ['proactive.', 'B'],
  ['local.', 'C'],
  ['cross_session.', 'C'],
  ['other_party.', 'C'],
  ['outbound.', 'C'],
  ['data.delete', 'C'],
  ['delete.', 'C'],
];

export function levelOfPermission(permission: string): AuthLevel {
  let best: AuthLevel | undefined;
  let bestLength = -1;
  for (const [prefix, level] of PERMISSION_LEVELS) {
    if (permission.startsWith(prefix) && prefix.length > bestLength) {
      best = level;
      bestLength = prefix.length;
    }
  }
  return best ?? 'C';
}

/**
 * 一个工具需要哪一级：只取预审实现的权限。没有声明权限 = 不知道它能做什么 = C。
 * 传 undefined（实现未登记）同样按 C：调用方本来就不该放行。
 */
export function requiredLevelOf(implementation: ImplementationInfo | undefined): AuthLevel {
  const permissions = implementation?.permissions;
  if (permissions === undefined || permissions.length === 0) return 'C';
  return maxLevel(permissions.map(levelOfPermission));
}
