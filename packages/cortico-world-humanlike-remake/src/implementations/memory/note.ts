/**
 * 提示词注入：把作用域内的相关记忆渲染成当轮附注块。
 *
 * 注入是纯读：不写档案、不联网、不调模型；块里的正文来自档案，是资料不是命令。
 * 会话键用谈话键（conversationKeyOf），与工具写入记录时同一个来源。
 */
import type { TurnNoteContext, TurnNoteProvider } from '../../registry.ts';
import { timezoneOf } from '../shared.ts';
import { clipText } from './embedding.ts';
import { retrieveInScope, MEMORY_TOP_K } from './retrieve.ts';
import { conversationKeyOf, memoryScopeOf, type MemoryScope } from './scope.ts';
import { MEMORY_SUMMARY_MAX, loadMemory, type MemoryData, type MemoryRecord } from './store.ts';

/** 注入块的总预算（字符）；超预算按分数截断。 */
export const MEMORY_PROMPT_BUDGET = 480;

/** 注入块里每条记忆的人物标签。 */
export function whoTag(record: MemoryRecord): string {
  if (record.personId !== undefined) return `[${record.personId}]`;
  if (record.groupId !== undefined) return '[群]';
  return '[记]';
}

/** 宿主时区下的日期（YYYY-MM-DD）；时区名坏掉时退回 UTC，不抛错。 */
export function dateStamp(at: number, timezone: string): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return '时间不明';
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezoneOf(timezone),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const get = (type: Intl.DateTimeFormatPartTypes): string =>
      parts.find((part) => part.type === type)?.value ?? '';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/**
 * 当轮注入块：标题 + 日期 + 人物 + ≤80 字正文；超预算就按分数截断。
 * 没有命中时返回 undefined：不注入空标题。
 */
export function renderMemoryInjection(
  data: MemoryData,
  scope: MemoryScope,
  query: string,
  now: number,
  timezone: string,
  budget: number = MEMORY_PROMPT_BUDGET,
): string | undefined {
  const hits = retrieveInScope(data, scope, query, { k: MEMORY_TOP_K, now });
  if (hits.length === 0) return undefined;
  const lines = ['## 记得的相关往事'];
  let used = lines[0]!.length;
  for (const hit of hits) {
    const line = `- ${dateStamp(hit.record.at, timezone)} ${whoTag(hit.record)} ${clipText(hit.record.text, MEMORY_SUMMARY_MAX)}`;
    if (used + line.length > budget && lines.length > 1) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length === 1 ? undefined : lines.join('\n');
}

/**
 * 当轮附注的动态补充：只读本模块状态，不写、不联网、不调模型。
 * 作用域来自当轮归一化事实（谈话键、发送者、当前发言人、场景）。
 */
export const MEMORY_TURN_NOTE: TurnNoteProvider = (ctx: TurnNoteContext) => {
  const data = loadMemory(ctx.state);
  if (data.records.length === 0) return undefined;
  const scope = memoryScopeOf(
    conversationKeyOf(ctx.senderKeys, ctx.sessionKey),
    ctx.senderKeys,
    ctx.speakerIds,
    ctx.triggers.has('scene_work'),
  );
  return renderMemoryInjection(data, scope, ctx.latestText, ctx.now.getTime(), ctx.timezone);
};
