/**
 * 社交作用域与隐私裁剪。
 *
 * 定义（写进契约，不靠注释猜）：
 * - 谈话键：由发送者键派生。群聊 `group:<群 id>`，私聊 `private:<人 id>`；
 *   发送者键为空时退回宿主会话键。键的解析与格式化只用 parseScopeKey/formatScopeKey。
 * - 身份：只认当轮来信的发言人 id（信封 sender 归一化），不接受模型自报的名字。
 * - 私聊画像只在本人私聊里可见；群聊只给群级摘要。工作场景只给群级摘要，
 *   私聊里不注入任何私人画像。
 * - 黑名单（人/群）在分析入口就跳过：不建画像、不记词条、不进审核。
 */
import { personVisibleIn, sceneAllows, sceneOf, speakerScopeOf } from '../shared.ts';
import { decideEntry, moduleScopeOf, type ModuleScope } from '../scope-bridge.ts';
import type { DataPlanePort } from '../../data-plane.ts';
import type { ScopeDescriptor } from 'humanlike-playbook-schema';
import type { ChannelKind, SceneName, SocialScopeLike } from './types.ts';

export type { ChannelKind };

/**
 * 谈话键的两种正规形状；unknown 是发送者范围为空时的宿主会话键。
 * 用判别联合代替手写 slice 与模板字符串，前缀只在这里出现一次。
 */
export type ScopeKey =
  | { readonly kind: 'group'; readonly id: string }
  | { readonly kind: 'private'; readonly id: string }
  | { readonly kind: 'unknown'; readonly key: string };

const GROUP_PREFIX = 'group:';
const PRIVATE_PREFIX = 'private:';

export function parseScopeKey(key: string): ScopeKey {
  if (key.startsWith(GROUP_PREFIX)) return { kind: 'group', id: key.slice(GROUP_PREFIX.length) };
  if (key.startsWith(PRIVATE_PREFIX)) return { kind: 'private', id: key.slice(PRIVATE_PREFIX.length) };
  return { kind: 'unknown', key };
}

export function formatScopeKey(scope: ScopeKey): string {
  return scope.kind === 'unknown' ? scope.key : `${scope.kind}:${scope.id}`;
}

/** 群键里的群 id；不是群键时 undefined（调用方不必手写 slice）。 */
export function groupIdOf(key: string | undefined): string | undefined {
  if (key === undefined) return undefined;
  const parsed = parseScopeKey(key);
  return parsed.kind === 'group' ? parsed.id : undefined;
}

export interface SocialScope extends SocialScopeLike {
  /** 谈话键（group:<id> / private:<id> / 宿主会话键）。 */
  readonly conversationKey: string;
  readonly senderKeys: ReadonlySet<string>;
  readonly speakers: ReadonlySet<string>;
  /** 谈话种类；群/私聊的具体 id 在 group/person 里。 */
  readonly channelKind: ChannelKind;
  readonly group?: string;
  /** 唯一可确定的当前发言人；一批里有多个就不猜。 */
  readonly person?: string;
  readonly scene: SceneName;
  /** 五词模型的请求范围与活事实：可见性判定只走它。 */
  readonly module: ModuleScope;
}

export interface SocialScopeOptions {
  readonly pack?: string;
  readonly now?: number;
  readonly dataPlane?: DataPlanePort;
}

function moduleOf(
  senderKeys: ReadonlySet<string>,
  speakers: ReadonlySet<string>,
  triggers: ReadonlySet<string>,
  sessionId: string,
  scene: SceneName,
  options: SocialScopeOptions,
): ModuleScope {
  return moduleScopeOf({
    ...(options.pack === undefined ? {} : { pack: options.pack }),
    sessionId,
    senderKeys,
    speakerIds: speakers,
    triggers,
    scene,
    now: options.now ?? 0,
    ...(options.dataPlane === undefined ? {} : { dataPlane: options.dataPlane }),
  });
}

export function socialScopeOf(
  senderKeys: ReadonlySet<string>,
  speakers: ReadonlySet<string>,
  triggers: ReadonlySet<string>,
  sessionId: string,
  scene: SceneName = 'default',
  options: SocialScopeOptions = {},
): SocialScope {
  const base = speakerScopeOf(senderKeys, speakers, triggers, sessionId);
  return {
    conversationKey: base.conversationKey,
    senderKeys,
    speakers,
    channelKind: base.channel,
    ...(base.group === undefined ? {} : { group: base.group }),
    ...(base.person === undefined ? {} : { person: base.person }),
    work: base.work,
    scene,
    module: moduleOf(senderKeys, speakers, triggers, sessionId, scene, options),
  };
}

/** 一个人的画像的数据范围：本人私聊 + 主体（旧档没有新轴时的映射也正是这一条）。 */
export function personDataScopeOf(personId: string, pack: string): ScopeDescriptor {
  return { pack, location: { kind: 'private', id: personId }, subject: personId };
}

/** 一个群的画像的数据范围：群位置。 */
export function groupDataScopeOf(groupId: string, pack: string): ScopeDescriptor {
  return { pack, location: { kind: 'group', id: groupId } };
}

/** 私人画像只在本人私聊里可见（群聊、工作场景、他人私聊都不行）。 */
export function canSeePersonProfile(scope: SocialScope, personId: string): boolean {
  return decideEntry(scope.module, personDataScopeOf(personId, scope.module.pack), 'read').allowed;
}

/**
 * 审核/词典里按人的条目是否可见：与 canSeePersonProfile 同一套规则，
 * 但不依赖完整的 SocialScope（面板与渲染只需要最小形状）。
 * 没有 module 的旧调用形状按旧规则降级（只在本人私聊）。
 */
export function personScopeVisible(scope: SocialScopeLike & { readonly module?: ModuleScope }, personId: string): boolean {
  if (scope.module !== undefined) {
    return decideEntry(scope.module, personDataScopeOf(personId, scope.module.pack), 'read').allowed;
  }
  return personVisibleIn(
    {
      work: scope.work,
      channel: scope.channelKind ?? 'unknown',
      ...(scope.person === undefined ? {} : { person: scope.person }),
    },
    personId,
  );
}

/** 群级摘要只在当前群会话里可见；工作场景允许（它只有群级事实）。 */
export function canSeeGroupProfile(scope: SocialScope, groupId: string): boolean {
  return decideEntry(scope.module, groupDataScopeOf(groupId, scope.module.pack), 'read').allowed;
}

/** 黑名单原文：竖线/逗号/顿号/分号分隔，去空白去重。 */
export function optOutIds(raw: unknown): Set<string> {
  if (typeof raw !== 'string') return new Set();
  return new Set(
    raw
      .split(/[|,，、;；\s]+/)
      .map((item) => item.trim())
      .filter((item) => item !== ''),
  );
}

/**
 * 是否命中黑名单。人和群都按「裸 id 或完整键」匹配：
 * 配 `12345` 和配 `group:12345` 都能挡住同一件事，不逼用户记前缀。
 */
export function isOptedOut(ids: ReadonlyArray<string | undefined>, raw: unknown): boolean {
  const blocked = optOutIds(raw);
  if (blocked.size === 0) return false;
  for (const id of ids) {
    if (id === undefined || id === '') continue;
    if (blocked.has(id)) return true;
    const bare = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id;
    if (blocked.has(bare)) return true;
  }
  return false;
}
