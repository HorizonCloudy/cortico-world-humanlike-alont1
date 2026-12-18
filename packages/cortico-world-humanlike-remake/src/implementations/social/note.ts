/**
 * 当轮附注：只注入已批准的印象与梗，按场景预设与作用域裁剪，受字符预算硬限制。
 *
 * 隐私红线在这里落地：
 * - 私聊画像只在本人私聊里出现（canSeePersonProfile）；
 * - 群聊只给群级摘要与当前发言人的群内计数，不带任何人的私聊内容；
 * - 工作场景只给群级摘要；quiet 场景一条都不给；
 * - 每条印象都带「印象，可能不准」的限定，不写成事实。
 */
import type { SocialScope } from './scope.ts';
import { canSeeGroupProfile, canSeePersonProfile, groupIdOf, sceneAllows } from './scope.ts';
import {
  SOCIAL_DEFAULT_BUDGET,
  SOCIAL_MAX_BUDGET,
  SOCIAL_MIN_BUDGET,
  type SocialData,
  type SceneName,
} from './types.ts';
import { styleHintOf } from './text.ts';
import { approvedForScope } from './review.ts';

export interface SocialNoteOptions {
  readonly scene?: SceneName;
  /** 原始面板值；夹取只在本函数里做一次。 */
  readonly budget?: number;
}

/** 预算的原始夹取：面板与附注共用这一段。 */
export function clampBudget(value: unknown): number {
  const raw = typeof value === 'number' && Number.isFinite(value) ? value : SOCIAL_DEFAULT_BUDGET;
  return Math.max(SOCIAL_MIN_BUDGET, Math.min(SOCIAL_MAX_BUDGET, Math.floor(raw)));
}

/** 预算：先夹到 [min,max]，场景预设只在自己的上限内覆盖。 */
export function budgetOf(value: unknown, scene: SceneName): number {
  const capped = clampBudget(value);
  const sceneCap: Record<SceneName, number> = {
    default: capped,
    group: Math.min(capped, 500),
    private: Math.min(capped, 500),
    quiet: 0,
  };
  return sceneCap[scene];
}

const mainTopicOf = (data: SocialData, channel: string): string => {
  const id = data.mainTopicByChannel[channel];
  if (id === undefined) return '';
  const thread = data.topics.find((topic) => topic.id === id);
  return thread === undefined || thread.status === 'closed' ? '' : thread.label;
};

const HEADER = '## 社交印象（只是印象，可能不准，别当事实念出来）';

/**
 * 渲染社交附注；没有任何可给的内容时返回 undefined（不投空块）。
 * 只读档案，不写任何状态。
 */
export function renderSocialNote(
  data: SocialData,
  scope: SocialScope,
  options: SocialNoteOptions = {},
): string | undefined {
  const scene = options.scene ?? scope.scene;
  if (!sceneAllows(scene, scope.channelKind, scope.work)) return undefined;
  const budget = budgetOf(options.budget, scene);
  if (budget <= 0) return undefined;

  const lines: string[] = [];
  if (scope.channelKind === 'group' && scope.group !== undefined) {
    const groupId = groupIdOf(scope.group);
    if (groupId !== undefined && canSeeGroupProfile(scope, groupId)) {
      const group = data.groups[groupId];
      if (group !== undefined && group.summary !== '') {
        lines.push(`- 这个群：${group.summary}`);
        const flavor = [group.register, group.vibe, group.norms.slice(0, 2).join('、')].filter(Boolean).join('；');
        if (flavor !== '') lines.push(`- 群里怎么说话：${flavor}`);
      }
      const jokes = approvedForScope(data, scope, 5);
      if (jokes.length > 0) {
        lines.push(
          `- 群里的梗：${jokes
            .map((entry) => `「${entry.term}」=${entry.meaning === '' ? '意思待补' : entry.meaning}`)
            .join('；')}（印象，可能不准）`,
        );
      }
      const main = mainTopicOf(data, scope.group);
      if (main !== '') lines.push(`- 当前主线话题：${main}`);
      const card = data.styleCards[`group:${groupId}`];
      if (card !== undefined) {
        const style = [card.tone, card.length, card.emoji, card.sticker, card.humor].filter(Boolean).join('、');
        if (style !== '') lines.push(`- 群风格：${style}`);
      }
      if (scope.person !== undefined) {
        const member = group?.members[scope.person];
        if (member !== undefined) {
          lines.push(`- 当前发言人：在这个群说过 ${member.count} 句（群级计数）。`);
        }
      }
    }
  }

  if (
    scope.channelKind === 'private' &&
    scope.person !== undefined &&
    canSeePersonProfile(scope, scope.person)
  ) {
    const person = data.people[scope.person];
    if (person !== undefined && person.summary !== '') {
      lines.push(`- 对方：${person.summary}`);
      const hint = styleHintOf(person.style);
      if (hint !== '') lines.push(`- 回话建议：${hint}`);
      lines.push(`- 关系：${person.stance.role}。`);
    }
    const slang = approvedForScope(data, scope, 4);
    if (slang.length > 0) {
      lines.push(
        `- 你们的黑话：${slang
          .map((entry) => `「${entry.term}」=${entry.meaning === '' ? '意思待补' : entry.meaning}`)
          .join('；')}（印象，可能不准）`,
      );
    }
    const main = mainTopicOf(data, scope.conversationKey);
    if (main !== '') lines.push(`- 当前话题：${main}`);
    const card = data.styleCards[`person:${scope.person}`];
    if (card !== undefined) {
      const style = [card.tone, card.length, card.emoji, card.sticker, card.humor].filter(Boolean).join('、');
      if (style !== '') lines.push(`- 对方的表达风格：${style}`);
    }
  }

  if (lines.length === 0) return undefined;
  // 硬上限：标题也算在预算里；预算连标题都放不下时截断标题，不整行超限。
  if (HEADER.length > budget) return HEADER.slice(0, budget);
  const kept: string[] = [HEADER];
  let used = HEADER.length;
  for (const line of lines) {
    if (used + 1 + line.length > budget) break;
    kept.push(line);
    used += 1 + line.length;
  }
  return kept.join('\n');
}
