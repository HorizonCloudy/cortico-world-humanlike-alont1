/**
 * 授权范围是判别联合，不是带前缀的字符串：
 * - session：会话级（A、C）。
 * - enablement：启用期（B，一次 start–stop）。
 *
 * 键编码与是否匹配都只看 kind 与 id，不靠字符串前缀猜。
 * 落盘形状也是这个对象；旧版本的前缀字符串不再兼容（升级后旧授权失效）。
 */
export type AuthorizationScope =
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'enablement'; readonly enablementId: string };

export const sessionScope = (sessionId: string): AuthorizationScope => ({
  kind: 'session',
  sessionId,
});

export const enablementScope = (enablementId: string): AuthorizationScope => ({
  kind: 'enablement',
  enablementId,
});

/** 范围里的 id（会话 id 或启用期 id）。 */
export function scopeId(scope: AuthorizationScope): string {
  return scope.kind === 'session' ? scope.sessionId : scope.enablementId;
}

/** 给人看的范围标签，只用于文案与面板显示。 */
export function scopeLabel(scope: AuthorizationScope): string {
  return `${scope.kind}:${scopeId(scope)}`;
}

/** 键编码的一段：kind 与 id 分开，避免不同 kind 的同名 id 相撞。 */
export function scopeKey(scope: AuthorizationScope): readonly [string, string] {
  return [scope.kind, scopeId(scope)];
}

/** 两个范围是否相同：只比 kind 与 id，不比字符串拼接结果。 */
export function sameScope(a: AuthorizationScope, b: AuthorizationScope): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === 'session'
    ? a.sessionId === (b as { sessionId: string }).sessionId
    : a.enablementId === (b as { enablementId: string }).enablementId;
}

export function isAuthorizationScope(value: unknown): value is AuthorizationScope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record['kind'] === 'session') {
    return typeof record['sessionId'] === 'string' && record['sessionId'] !== '';
  }
  if (record['kind'] === 'enablement') {
    return typeof record['enablementId'] === 'string' && record['enablementId'] !== '';
  }
  return false;
}
