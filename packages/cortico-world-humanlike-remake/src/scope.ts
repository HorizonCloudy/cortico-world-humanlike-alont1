/**
 * 壳侧的作用域归一化：把宿主给的当轮事实收成一份 ScopeDescriptor。
 *
 * 规则（与共享包的 scope.ts 同一套词）：
 * - 位置只从发送者键推导，且只认「唯一」：一个群键就是群，一个私聊键就是私聊；
 *   多个键、空 id、未知前缀都不猜。
 * - senderKey 的 group:/private: 前缀是**产生方约定**，不是宿主契约：
 *   解析失败一律回退成「仅 session、无 subject」，绝不把前缀当身份。
 * - session 是宿主会话键（ToolCallContext.role / TurnNoteContext.sessionKey），
 *   它永远是叶子，不会因为位置解析失败而丢失。
 * - subject 只认当轮实际发言人且唯一；一批里有多个发言人就不猜。
 * - private 位置与 subject 必须是同一个人：冲突时两者都不取，只留 session（最小）。
 * - 工作场景只收窄，不扩大：它由触发事实 scene_work 决定。
 *
 * 旧口径映射（legacyScopeOf）：
 * - 群键 → group 位置；私聊键 → private 位置；
 * - personId 只在位置能对上时作为 subject；私聊位置与 personId 冲突时保留 subject、
 *   丢掉位置（不把某人的数据算到通道另一个人头上）；
 * - 谈话键认不出前缀 → 仅 session，不猜（person/group 都不沿用）。
 */
import type { ScopeDescriptor, ScopeLocation, ScopePlane, ScopeScene } from 'humanlike-playbook-schema';
import { isScopeId, isValidScope } from 'humanlike-playbook-schema';

/** 一轮谈话的作用域事实：描述符 + 判定需要的活事实。 */
export interface ScopeFacts {
  readonly scope: ScopeDescriptor;
  readonly speakers: ReadonlySet<string>;
  readonly work: boolean;
  readonly scene: ScopeScene;
  readonly plane: ScopePlane;
  /** 归一化时被放弃的字段（诊断与回执用；不含正文）。 */
  readonly notes: readonly string[];
}

export interface ConversationScopeInput {
  readonly pack: string;
  /** 宿主会话键；永远是叶子。缺省表示没有会话上下文（只按位置/主体判定）。 */
  readonly sessionId?: string;
  readonly senderKeys: ReadonlySet<string>;
  readonly speakerIds: ReadonlySet<string>;
  readonly triggers?: ReadonlySet<string>;
  readonly scene?: ScopeScene;
  readonly plane?: ScopePlane;
}

/** 键的种类：只按前缀分类，不解析 id 之外的任何语义。 */
function keyKind(key: string): 'group' | 'private' | 'unknown' {
  if (key.startsWith('group:')) return 'group';
  if (key.startsWith('private:')) return 'private';
  return 'unknown';
}

/** 唯一的位置键：同类恰好一个、没有另一类、id 合法；否则 undefined（不猜）。 */
export function uniqueLocationOf(
  senderKeys: ReadonlySet<string>,
): ScopeLocation | undefined {
  const groups = [...senderKeys].filter((key) => keyKind(key) === 'group');
  const privates = [...senderKeys].filter((key) => keyKind(key) === 'private');
  const unknown = [...senderKeys].filter((key) => keyKind(key) === 'unknown');
  // 未知前缀与已知前缀混在一起时不猜：产生方约定可能变了，宁可只留 session。
  if (unknown.length > 0) return undefined;
  if (groups.length === 1 && privates.length === 0) {
    const id = groups[0]!.slice('group:'.length);
    return isScopeId(id) ? { kind: 'group', id } : undefined;
  }
  if (privates.length === 1 && groups.length === 0) {
    const id = privates[0]!.slice('private:'.length);
    return isScopeId(id) ? { kind: 'private', id } : undefined;
  }
  return undefined;
}

/** 当轮事实 → 作用域事实。这是谈话面唯一的归一化入口。 */
export function conversationScopeFacts(input: ConversationScopeInput): ScopeFacts {
  const notes: string[] = [];
  const location = uniqueLocationOf(input.senderKeys);
  if (location === undefined && input.senderKeys.size > 0) {
    notes.push('发送者键认不出唯一的位置：只保留会话，不猜群或私聊');
  }
  const session =
    input.sessionId === undefined
      ? undefined
      : isScopeId(input.sessionId)
        ? input.sessionId
        : undefined;
  if (input.sessionId !== undefined && session === undefined) {
    notes.push('宿主会话键不合法：作用域只剩位置');
  }
  const speakers = input.speakerIds;
  const uniqueSpeaker = speakers.size === 1 ? [...speakers][0] : undefined;
  if (speakers.size > 1) notes.push('本批有多个发言人：不把其中任何一个当成主体');

  let effectiveLocation = location;
  let subject = uniqueSpeaker;
  if (location?.kind === 'private' && subject !== undefined && subject !== location.id) {
    // 通道说是 A，信封说是 B：两个都不信，只留 session。
    notes.push('私聊通道 id 与当前发言人不一致：丢掉位置与主体，只保留会话');
    effectiveLocation = undefined;
    subject = undefined;
  }

  const scope: ScopeDescriptor = {
    pack: input.pack,
    ...(effectiveLocation === undefined ? {} : { location: effectiveLocation }),
    ...(session === undefined ? {} : { session }),
    ...(subject === undefined ? {} : { subject }),
  };
  if (!isValidScope(scope, { plane: input.plane ?? 'conversation' })) {
    // 归一化结果不合法（例如包 id 有问题）时退到最小：只留 pack。
    notes.push('归一化后的作用域不合法：退到包级最小范围');
    return {
      scope: { pack: input.pack },
      speakers,
      work: input.triggers?.has('scene_work') === true,
      scene: input.scene ?? 'default',
      plane: input.plane ?? 'conversation',
      notes,
    };
  }
  return {
    scope,
    speakers,
    work: input.triggers?.has('scene_work') === true,
    scene: input.scene ?? 'default',
    plane: input.plane ?? 'conversation',
    notes,
  };
}

export interface LegacyScopeInput {
  readonly pack: string;
  /** 旧记录归档用的谈话键（group:<id> / private:<id> / 宿主会话键 / 空）。 */
  readonly sessionKey?: string;
  readonly personId?: string;
  readonly groupId?: string;
  /** 谈话键为空时兜底用的会话（面板显式参数）；没有就只留包级。 */
  readonly fallbackSession?: string;
}

/** 旧口径 → 新描述符（见文件头的映射规则）。 */
export function legacyScopeOf(input: LegacyScopeInput): ScopeDescriptor {
  const personId = input.personId !== undefined && isScopeId(input.personId) ? input.personId : undefined;
  let location: ScopeLocation | undefined;
  let session: string | undefined;
  const key = input.sessionKey ?? '';

  if (input.groupId !== undefined && isScopeId(input.groupId)) {
    // 旧的群级字段本身就是群 id（不带前缀）或完整群键。
    const raw = input.groupId.startsWith('group:') ? input.groupId.slice('group:'.length) : input.groupId;
    if (isScopeId(raw)) location = { kind: 'group', id: raw };
  }
  if (location === undefined && key !== '') {
    const kind = keyKind(key);
    const id = key.slice(key.indexOf(':') + 1);
    if (kind === 'unknown') {
      // 未知口径：仅 session，不猜（person 也不沿用）。
      return { pack: input.pack, session: key };
    }
    if (isScopeId(id)) location = { kind, id };
    else session = key;
  }
  if (location === undefined && session === undefined) {
    const fallback = input.fallbackSession;
    if (fallback !== undefined && isScopeId(fallback)) session = fallback;
  }
  // 私聊位置与 person 冲突：保留主体，丢掉位置（不把某人的数据算到通道另一个人头上）。
  let subject = personId;
  if (location?.kind === 'private' && subject !== undefined && subject !== location.id) {
    location = undefined;
  }
  return {
    pack: input.pack,
    ...(location === undefined ? {} : { location }),
    ...(session === undefined ? {} : { session }),
    ...(subject === undefined ? {} : { subject }),
  };
}

/** 作用域的稳定索引键：正规格式，不含正文。 */
export function scopeKeyOf(scope: ScopeDescriptor): string {
  const parts = [`pack:${scope.pack}`];
  if (scope.location !== undefined) parts.push(`${scope.location.kind}:${scope.location.id}`);
  if (scope.session !== undefined) parts.push(`session:${scope.session}`);
  if (scope.subject !== undefined) parts.push(`subject:${scope.subject}`);
  return parts.join('/');
}

/**
 * 管理面（面板/导出）的显式请求范围：没有当轮上下文，只认参数。
 * 缺省是包级（最宽的管理范围）；调用方必须自己确认包级导出。
 */
export function managementScopeOf(
  pack: string,
  raw: unknown,
  fallbackSession?: string,
): ScopeDescriptor {
  if (raw === undefined) {
    return {
      pack,
      ...(fallbackSession === undefined ? {} : { session: fallbackSession }),
    };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    // 面板上也接受旧口径的单个键：group:/private: 当位置，其余当会话。
    if (trimmed.startsWith('group:') || trimmed.startsWith('private:')) {
      return legacyScopeOf({ pack, sessionKey: trimmed });
    }
    return legacyScopeOf({ pack, sessionKey: trimmed, ...(fallbackSession === undefined ? {} : { fallbackSession }) });
  }
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const location = record['location'];
    const session = record['session'];
    const subject = record['subject'];
    return {
      pack,
      ...(location === undefined ? {} : { location: location as ScopeLocation }),
      ...(typeof session === 'string' ? { session } : {}),
      ...(typeof subject === 'string' ? { subject } : {}),
    };
  }
  return { pack };
}
