/**
 * humanlike-social 的九个工具：观察、画像、回捞、审核列表、批准、拒绝、删除、导出、统计。
 *
 * 身份与作用域只从当轮事实取（ctx.senderKeys / ctx.speakerIds / ctx.triggers），
 * 不接受模型自报的名字。隐私红线：
 * - 私聊画像只在本人私聊里返回；群聊只返回群级摘要；
 * - 黑名单在观察入口就跳过；
 * - 删除是 C 级，按人删除会精确扣掉此人在群统计里的贡献。
 *
 * 检索用共享层的关键词/BM25 接口（implementations/bm25.ts）。
 * memory 包与 social 包是互斥的 activePack，不能同时启用，所以这里始终是关键词/TF-IDF 模式；
 * 即使 memory 包没有启用，social 单装也能跑。
 */
import type {
  ImplementationContext,
  ImplementationResult,
  RegisteredImplementation,
  TurnNoteContext,
} from '../../registry.ts';
import { messageOf } from '../../util.ts';
import { deletionRefusals } from '../../data-plane.ts';
import {
  ImplementationArgError,
  argText,
  currentPersonOf,
  nowOf,
  permissionsOf,
  scanSessionEvents,
  sceneOf,
} from '../shared.ts';
import { bm25 } from '../bm25.ts';
import { applyInbound, inboundOf } from './analyze.ts';
import { budgetOf, renderSocialNote } from './note.ts';
import { clampRetentionDays } from './limits.ts';
import { approveReview, generateCandidates, rejectReview, reviewInScope } from './review.ts';
import {
  canSeeGroupProfile,
  canSeePersonProfile,
  groupDataScopeOf,
  groupIdOf,
  isOptedOut,
  personDataScopeOf,
  personScopeVisible,
  socialScopeOf,
  type SocialScope,
} from './scope.ts';
import { auditExport, manifestOf } from '../scope-bridge.ts';
import {
  SOCIAL_OBSERVE_LIMIT,
  SOCIAL_OBSERVE_MAX,
  type LexEntry,
  type SceneName,
  type SocialData,
} from './types.ts';
import {
  clearAll,
  deletePerson,
  exportPerson,
  pruneCaps,
  requireSocial,
  saveSocial,
  sweepRetention,
} from './store.ts';

/* ── 共用 ────────────────────────────────────────────────────── */

function sceneFrom(ctx: ImplementationContext): SceneName {
  return sceneOf(ctx.panel?.('social.scene'));
}

function optOutFrom(ctx: ImplementationContext): unknown {
  return ctx.panel?.('social.optOut');
}

function retentionFrom(ctx: ImplementationContext): number {
  return clampRetentionDays(ctx.panel?.('social.retentionDays'));
}

function scopeOf(ctx: ImplementationContext): SocialScope {
  return socialScopeOf(ctx.senderKeys, ctx.speakerIds, ctx.triggers, ctx.sessionId, sceneFrom(ctx), {
    ...(ctx.dataPlane === undefined ? {} : { pack: ctx.dataPlane.packId, dataPlane: ctx.dataPlane }),
    now: nowOf(ctx.now).getTime(),
  });
}

/**
 * 数值参数：类型不对或越界都是参数错误（与面板一致，不静默夹取）。
 * 只接受整数；范围由工具声明给。
 */
function integerArg(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ImplementationArgError(`${name} 必须是整数`);
  }
  if (value < min || value > max) {
    throw new ImplementationArgError(`${name} 必须在 ${min}–${max} 之间（收到 ${value}）`);
  }
  return value;
}

/** 词典条目在当前作用域是否可见：群按群、全局人人可见、按人的只在本人私聊。 */
function entryInScope(entry: LexEntry, scope: SocialScope): boolean {
  if (entry.scope === 'global') return true;
  if (entry.scope === 'group') return scope.group !== undefined && scope.group === `group:${entry.scopeId}`;
  return personScopeVisible(scope, entry.scopeId);
}

/* ── 观察 ────────────────────────────────────────────────────── */

export const SOCIAL_OBSERVE: RegisteredImplementation = {
  id: 'builtin.social_observe',
  description:
    '从当前会话的历史来信里统计人物/群画像、话题与梗候选。只读当前会话、只写本模块状态；零模型、零联网。候选先进审核队列，批准后才进提示词。',
  permissions: permissionsOf('builtin.social_observe'),
  async run(args, ctx): Promise<ImplementationResult> {
    const limit = integerArg(args['limit'], 'limit', 1, SOCIAL_OBSERVE_MAX, SOCIAL_OBSERVE_LIMIT);
    const scan = scanSessionEvents(ctx, limit);
    if (!scan.ok) return { text: scan.reason, failed: true };
    if (scan.events.length === 0) return { text: '没有可看的来信（当前会话历史为空）。' };
    const now = nowOf(ctx.now).getTime();
    const data = requireSocial(ctx.state);
    sweepRetention(data, now, retentionFrom(ctx));
    const optOut = optOutFrom(ctx);
    const allowedKeys = new Set(ctx.senderKeys);
    const scope = scopeOf(ctx);
    // 一次同步只分析当前谈话：群聊只读这个群，私聊只读这个人；别的会话的事件即使落在
    // 游标窗口里也不碰（不借 senderKeys 之外的窗，不把 A 的私聊读进群）。
    const allowedChannel =
      scope.channelKind === 'group'
        ? scope.group
        : scope.channelKind === 'private'
          ? scope.conversationKey
          : undefined;
    let messages = 0;
    const events = [...scan.events].sort((a, b) => a.cursor - b.cursor);
    for (const event of events) {
      const inbound = inboundOf(event);
      if (inbound === null) continue;
      // 只处理本会话的发送者范围：别的会话的事件一律不读。
      const senderKey = typeof event.senderKey === 'string' ? event.senderKey : inbound.channel;
      if (allowedKeys.size > 0 && !allowedKeys.has(senderKey) && !allowedKeys.has(inbound.channel)) continue;
      if (allowedChannel !== undefined && inbound.channel !== allowedChannel) continue;
      if (isOptedOut([inbound.personId, inbound.groupId, inbound.channel], optOut)) continue;
      const cursor = data.cursors[inbound.channel];
      if (cursor !== undefined && event.cursor <= cursor) continue;
      applyInbound(data, inbound, ctx.timezone);
      data.cursors[inbound.channel] = Math.max(cursor ?? 0, event.cursor);
      messages += 1;
    }
    const candidates = generateCandidates(data, now);
    pruneCaps(data);
    data.lastSyncAt = now;
    saveSocial(ctx, data);
    return {
      text:
        `看过 ${events.length} 条来信，更新 ${messages} 条。` +
        ` 人物 ${Object.keys(data.people).length} 人、群 ${Object.keys(data.groups).length} 个；` +
        `新候选 ${candidates} 条（进审核队列，批准后才进提示词）。`,
    };
  },
};

/* ── 画像 ────────────────────────────────────────────────────── */

export const SOCIAL_PROFILE: RegisteredImplementation = {
  id: 'builtin.social_profile',
  description:
    '看当前对象的社交印象：私聊只看本人，群聊只看群级摘要。返回的只是印象，不是事实；不带原始聊天记录。',
  permissions: permissionsOf('builtin.social_profile'),
  async run(args, ctx): Promise<ImplementationResult> {
    const scope = scopeOf(ctx);
    const data = requireSocial(ctx.state);
    const requested = argText(args['person']);
    // 显式参数先过身份校验；用校验后的规范 id，不用原始文本。
    const explicit = requested === '' ? '' : currentPersonOf(ctx.speakerIds, requested, 'person');
    const target = explicit !== '' ? explicit : scope.person;
    const lines: string[] = [];
    if (scope.channelKind === 'group' && scope.group !== undefined) {
      const groupId = groupIdOf(scope.group);
      if (groupId !== undefined && canSeeGroupProfile(scope, groupId)) {
        const group = data.groups[groupId];
        if (group !== undefined) {
          lines.push(`群 ${group.name === '' ? group.id : group.name}：${group.summary}`);
          if (group.botStance !== '') lines.push(`立场：${group.botStance}`);
          if (group.norms.length > 0) lines.push(`规范：${group.norms.join('、')}`);
        }
      }
    }
    if (target !== undefined && canSeePersonProfile(scope, target)) {
      const person = data.people[target];
      if (person !== undefined) {
        lines.push(person.summary);
        lines.push(`关系：${person.stance.role}；置信度 ${Math.round(person.confidence * 100)}%。`);
        if (person.topWords.length > 0) lines.push(`常说的词：${person.topWords.slice(0, 8).map((item) => item.word).join('、')}`);
        if (person.topics.length > 0) lines.push(`常聊：${person.topics.slice(0, 5).map((topic) => topic.label).join('、')}`);
        if (person.taboo.length > 0) lines.push(`别碰：${person.taboo.join('、')}`);
        lines.push(`证据 ${person.evidenceIds.length} 条（只存消息游标，不存原文）。`);
      } else {
        lines.push('还没有这个人的画像：先观察几轮再说。');
      }
    }
    if (lines.length === 0) {
      return {
        text: '当前场景没有可给的画像（群聊不给个人画像，工作场景只给群级，quiet 预设不注入）。',
      };
    }
    return { text: lines.join('\n') };
  },
};

/* ── 回捞 ────────────────────────────────────────────────────── */

export const SOCIAL_RECALL: RegisteredImplementation = {
  id: 'builtin.social_recall',
  description:
    '在当前作用域里按关键词/TF-IDF 检索已批准的梗、黑话、群气质与表达风格。不读未批准的候选，不跨人检索。',
  permissions: permissionsOf('builtin.social_recall'),
  async run(args, ctx): Promise<ImplementationResult> {
    const query = argText(args['query']);
    if (query === '') throw new ImplementationArgError('query 不能为空');
    const k = integerArg(args['k'], 'k', 1, 30, 8);
    const scope = scopeOf(ctx);
    const data = requireSocial(ctx.state);
    const docs: Array<{ id: string; text: string; line: string }> = [];
    for (const entry of data.lexicon.filter((item) => item.status === 'approved')) {
      if (!entryInScope(entry, scope)) continue;
      docs.push({
        id: entry.id,
        text: `${entry.term} ${entry.meaning} ${entry.usage} ${entry.examples.join(' ')}`,
        line: `- 「${entry.term}」：${entry.meaning === '' ? '意思待补' : entry.meaning}（印象，可能不准）`,
      });
    }
    if (scope.channelKind === 'group' && scope.group !== undefined) {
      const groupId = groupIdOf(scope.group);
      const group = groupId === undefined ? undefined : data.groups[groupId];
      if (group !== undefined && groupId !== undefined && canSeeGroupProfile(scope, groupId)) {
        docs.push({ id: `group:${group.id}`, text: `${group.summary} ${group.register} ${group.vibe}`, line: `- 群 ${group.id}：${group.summary}` });
      }
    }
    // 私聊画像只在本人私聊里可检索：工作场景、群聊、他人私聊都不行。
    if (scope.channelKind === 'private' && scope.person !== undefined && canSeePersonProfile(scope, scope.person)) {
      const person = data.people[scope.person];
      if (person !== undefined) {
        docs.push({ id: `person:${person.id}`, text: `${person.summary} ${person.topWords.map((item) => item.word).join(' ')}`, line: `- 对方：${person.summary}` });
      }
    }
    if (docs.length === 0) return { text: '还没有可检索的社交印象。' };
    const scores = bm25(query, docs.map((doc) => ({ id: doc.id, text: doc.text })));
    const ranked = docs
      .map((doc) => ({ doc, score: scores.get(doc.id) ?? 0 }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || (a.doc.id < b.doc.id ? -1 : 1))
      .slice(0, k);
    if (ranked.length === 0) return { text: '没有找到相关的社交印象（关键词模式）。' };
    return { text: ranked.map((item) => item.doc.line).join('\n') };
  },
};

/* ── 审核 ────────────────────────────────────────────────────── */

export const SOCIAL_REVIEW: RegisteredImplementation = {
  id: 'builtin.social_review',
  description: '看待审的梗/黑话候选（当前作用域内）。候选在批准前不会进提示词。',
  permissions: permissionsOf('builtin.social_review'),
  async run(args, ctx): Promise<ImplementationResult> {
    const k = integerArg(args['k'], 'k', 1, 100, 20);
    const scope = scopeOf(ctx);
    const data = requireSocial(ctx.state);
    const pending = reviewInScope(data, scope).slice(0, k);
    if (pending.length === 0) return { text: '审核队列是空的。' };
    return {
      text: pending
        .map(
          (item) =>
            `- ${item.id} 「${item.term}」（${item.kind}，置信度 ${item.confidence}）${
              item.context.length > 0 ? ` · 语境：${item.context.join(' / ')}` : ''
            }`,
        )
        .join('\n'),
    };
  },
};

/** 批准/拒绝共用的目标校验：只处理当前作用域里的待审项。 */
function pendingInScope(ctx: ImplementationContext, data: SocialData, id: string): void {
  const scope = scopeOf(ctx);
  const item = data.review.find((entry) => entry.id === id);
  if (item === undefined || item.status !== 'pending') {
    throw new ImplementationArgError(`没有找到待审候选 ${id}`);
  }
  const visible = reviewInScope(data, scope).some((entry) => entry.id === id);
  if (!visible) throw new ImplementationArgError(`候选 ${id} 不在当前会话的作用域里`);
}

export const SOCIAL_APPROVE: RegisteredImplementation = {
  id: 'builtin.social_approve',
  description: '批准一条待审候选并写释义；批准后才进提示词。面板与工具走同一份审核逻辑。',
  permissions: permissionsOf('builtin.social_approve'),
  async run(args, ctx): Promise<ImplementationResult> {
    const id = argText(args['id']);
    if (id === '') throw new ImplementationArgError('id 不能为空');
    const meaning = argText(args['meaning']);
    const data = requireSocial(ctx.state);
    pendingInScope(ctx, data, id);
    const entry = approveReview(data, id, meaning, nowOf(ctx.now).getTime());
    if (entry === null) throw new ImplementationArgError(`没有找到待审候选 ${id}`);
    saveSocial(ctx, data);
    return {
      text: `已收录「${entry.term}」：${entry.meaning === '' ? '意思待补（可在面板补充）' : entry.meaning}。现在会进提示词。`,
    };
  },
};

export const SOCIAL_REJECT: RegisteredImplementation = {
  id: 'builtin.social_reject',
  description: '拒绝一条待审候选；拒绝的候选不会进提示词，同一个词不再重复提议。',
  permissions: permissionsOf('builtin.social_reject'),
  async run(args, ctx): Promise<ImplementationResult> {
    const id = argText(args['id']);
    if (id === '') throw new ImplementationArgError('id 不能为空');
    const data = requireSocial(ctx.state);
    pendingInScope(ctx, data, id);
    const ok = rejectReview(data, id, nowOf(ctx.now).getTime());
    if (!ok) throw new ImplementationArgError(`没有找到待审候选 ${id}`);
    saveSocial(ctx, data);
    return { text: `已拒绝 ${id}：它不会进提示词。` };
  },
};

/* ── 删除与导出 ──────────────────────────────────────────────── */

export const SOCIAL_FORGET: RegisteredImplementation = {
  id: 'builtin.social_forget',
  description:
    '删除社交数据（C 级，每次单独确认）：给 person 删这个人的全部数据（画像、风格卡、词条、审核、群统计贡献），all=true 清空全部。不可恢复。',
  permissions: permissionsOf('builtin.social_forget'),
  async run(args, ctx): Promise<ImplementationResult> {
    const all = args['all'] === true;
    const data = requireSocial(ctx.state);
    const scope = scopeOf(ctx);
    if (all) {
      const records = [
        ...Object.values(data.people).map((profile) => ({
          id: `person:${profile.id}`,
          text: profile.summary,
          scope: personDataScopeOf(profile.id, scope.module.pack),
        })),
        ...Object.values(data.groups).map((profile) => ({
          id: `group:${profile.id}`,
          text: profile.summary,
          scope: groupDataScopeOf(profile.id, scope.module.pack),
        })),
      ];
      clearAll(data);
      saveSocial(ctx, data);
      let refusals: string | undefined;
      try {
        refusals = deletionRefusals(
          ctx.dataPlane?.deletion?.onDelete({ records, scope: scope.module.request }),
        );
      } catch (error) {
        // 删除已经生效，不回滚；但级联没做完要说清楚。
        refusals = messageOf(error);
      }
      return {
        text:
          '已清空社交档案（文件保留为空档；不可恢复）。' +
          (refusals === undefined ? '' : `（级联没做完：${refusals}）`),
      };
    }
    const requested = argText(args['person']);
    const person = requested !== '' ? currentPersonOf(ctx.speakerIds, requested, 'person') : scope.person;
    if (person === undefined || person === '') {
      throw new ImplementationArgError('person 只能删当前私聊对象或本人：群聊里请先明确是哪位当前发言人');
    }
    if (!canSeePersonProfile(scope, person)) {
      throw new ImplementationArgError('只能删当前私聊对象的社交数据；不能删别人的画像');
    }
    const profile = data.people[person];
    const report = deletePerson(data, person, nowOf(ctx.now).getTime());
    saveSocial(ctx, data);
    let refusals: string | undefined;
    try {
      refusals = deletionRefusals(
        ctx.dataPlane?.deletion?.onDelete({
          records: [
            {
              id: `person:${person}`,
              text: profile?.summary ?? '',
              scope: personDataScopeOf(person, scope.module.pack),
            },
          ],
          scope: scope.module.request,
          person,
        }),
      );
    } catch (error) {
      // 同上：删除已生效，不回滚。
      refusals = messageOf(error);
    }
    return {
      text:
        `已删除 ${person} 的社交数据：画像 ${report.person ? 1 : 0}、风格卡 ${report.styleCard ? 1 : 0}、` +
        `词条 ${report.lexicon}、审核 ${report.review}、群成员 ${report.groups}、词统计 ${report.terms}、话题 ${report.topics}。` +
        (refusals === undefined ? '' : `（级联没做完：${refusals}）`),
    };
  },
};

export const SOCIAL_EXPORT: RegisteredImplementation = {
  id: 'builtin.social_export',
  description: '按人导出社交数据（完整 JSON 文本，不截断）：画像、风格卡、词条、审核与群统计贡献。只导当前私聊对象。',
  permissions: permissionsOf('builtin.social_export'),
  async run(args, ctx): Promise<ImplementationResult> {
    const scope = scopeOf(ctx);
    if (scope.channelKind !== 'private') {
      throw new ImplementationArgError('person 只能导当前私聊对象：群聊里没有可导出的个人画像');
    }
    const requested = argText(args['person']);
    const person = requested !== '' ? currentPersonOf(ctx.speakerIds, requested, 'person') : scope.person;
    if (person === undefined || person === '') {
      throw new ImplementationArgError('person 只能导当前私聊对象：先明确是哪位当前发言人');
    }
    if (!canSeePersonProfile(scope, person)) {
      throw new ImplementationArgError('只能导当前私聊对象的社交数据；不能导别人的画像');
    }
    const data = requireSocial(ctx.state);
    const now = nowOf(ctx.now).getTime();
    const sections = [{ name: 'person', count: 1 }];
    const manifest = manifestOf({
      now,
      operator: person,
      operatorPack: scope.module.pack,
      scope: scope.module.request,
      sections,
    });
    const payload = {
      ...exportPerson(data, person),
      scope: scope.module.request,
      ...(manifest.ok ? { manifest: manifest.manifest } : {}),
    };
    if (manifest.ok) {
      auditExport(scope.module, {
        scope: scope.module.request,
        sections,
        confirmedPack: false,
      });
    }
    // 不截断：截断会产出非法 JSON。内容大时由面板导出同一份数据。
    return { text: JSON.stringify(payload, null, 2) };
  },
};

/* ── 统计 ────────────────────────────────────────────────────── */

/** 当前作用域内的计数：不报全局数（工作场景尤其不能借统计泄露私人画像）。 */
function scopedCounts(data: SocialData, scope: SocialScope): Record<string, number> {
  const personVisible = scope.person !== undefined && canSeePersonProfile(scope, scope.person);
  const groupId = groupIdOf(scope.group);
  const groupVisible = groupId !== undefined && data.groups[groupId] !== undefined;
  const inScope = data.lexicon.filter((entry) => entryInScope(entry, scope));
  const review = reviewInScope(data, scope, 'pending');
  return {
    people: personVisible ? 1 : 0,
    groups: groupVisible ? 1 : 0,
    topics: data.topics.filter((topic) => topic.channel === scope.conversationKey).length,
    lexicon: inScope.length,
    approved: inScope.filter((entry) => entry.status === 'approved').length,
    pending: review.length,
    rejected: inScope.filter((entry) => entry.status === 'rejected').length,
    tombstones: data.tombstones.filter(
      (item) =>
        (personVisible && scope.person !== undefined && item.personId === scope.person) ||
        (groupId !== undefined && item.groupId === groupId),
    ).length,
  };
}

export const SOCIAL_STATS: RegisteredImplementation = {
  id: 'builtin.social_stats',
  description: '社交档案在当前作用域内的计数与状态（不返回任何人的原文，不报全局数）。',
  permissions: permissionsOf('builtin.social_stats'),
  async run(_args, ctx): Promise<ImplementationResult> {
    const scope = scopeOf(ctx);
    const data = requireSocial(ctx.state);
    const counts = scopedCounts(data, scope);
    const lines = [
      `人物 ${counts['people']} · 群 ${counts['groups']} · 话题 ${counts['topics']}`,
      `词典：已批准 ${counts['approved']} · 待审 ${counts['pending']} · 已拒绝 ${counts['rejected']}`,
      `场景预设：${scope.scene} · 注入预算 ${budgetOf(ctx.panel?.('social.promptBudget'), scope.scene)} 字 · 保留 ${retentionFrom(ctx)} 天`,
      `当前作用域：${scope.channelKind}${scope.group === undefined ? '' : `（${scope.group}）`}${scope.work ? ' · 工作场景' : ''}`,
      `墓碑 ${counts['tombstones']} 条（只留标识与时间）`,
    ];
    return { text: lines.join('\n') };
  },
};

/** 模块声明绑定的九个工具；registry 把它们并进实现表。 */
export const SOCIAL_IMPLEMENTATIONS: readonly RegisteredImplementation[] = [
  SOCIAL_OBSERVE,
  SOCIAL_PROFILE,
  SOCIAL_RECALL,
  SOCIAL_REVIEW,
  SOCIAL_APPROVE,
  SOCIAL_REJECT,
  SOCIAL_FORGET,
  SOCIAL_EXPORT,
  SOCIAL_STATS,
];

/** 附注提供者：只读档案，按场景与作用域裁剪。 */
export function socialTurnNote(ctx: TurnNoteContext): string | undefined {
  try {
    const data = requireSocial(ctx.state);
    const scope = socialScopeOf(
      ctx.senderKeys,
      ctx.speakerIds,
      ctx.triggers,
      ctx.sessionKey,
      sceneOf(ctx.panel?.('social.scene')),
      {
        ...(ctx.dataPlane === undefined ? {} : { pack: ctx.dataPlane.packId, dataPlane: ctx.dataPlane }),
        now: ctx.now.getTime(),
      },
    );
    // 面板值原样传入：夹取只在 budgetOf 里做一次。
    const rawBudget = ctx.panel?.('social.promptBudget');
    return renderSocialNote(data, scope, {
      scene: scope.scene,
      ...(typeof rawBudget === 'number' ? { budget: rawBudget } : {}),
    });
  } catch (error) {
    // 附注是旁路：档案坏了不阻断聊天，只在附注里说一句。
    return `社交印象不可用：${messageOf(error)}`;
  }
}
