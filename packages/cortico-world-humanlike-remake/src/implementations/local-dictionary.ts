/**
 * 本地词典：只查当前会话的事件库，不联网、不读别的会话。
 *
 * 会话范围：事件没有 session id，壳把该会话的 senderKeys 与历史边界交进来；
 * 这里按 senderKeys 过滤，并按 beforeCursor（不含）排除当轮提问。
 * 早先的提问/请求也排除（与 direct_request 同一套问句判定），不只排本批：
 * 否则上一轮的问题会变成下一轮的「词条」。
 */
import type { RegisteredImplementation } from '../registry.ts';
import { isIncomingEvent, isRequestEvent } from '../turn.ts';
import { ImplementationArgError, permissionsOf, scanSessionEvents } from './shared.ts';

/** 回执里最多列几条命中；再多的用总数说明。 */
const DISPLAY_LIMIT = 5;

/**
 * 从边界往前最多扫多少条事件。range 的 limit 从区间末尾取，所以先拿到的是最近的
 * 历史窗口；窗口内先过滤再截断，不会因为更早的命中占满 limit 而误报「没查到」。
 * 多个发送者键时宿主只支持单个 senderKey 过滤，窗口可能被别的发送者稀释；
 * 这是宿主查询能力的折中，超过窗口的极老词条仍可能查不到。
 */
const HISTORY_SCAN_LIMIT = 500;

const sameTerm = (text: string, term: string): boolean => text.toLowerCase().includes(term.toLowerCase());

export const LOCAL_DICTIONARY: RegisteredImplementation = {
  id: 'builtin.local_dictionary',
  description: '在当前会话事件里查一个词，返回命中片段；不联网、不读其他会话。',
  permissions: permissionsOf('builtin.local_dictionary'),
  async run(args, ctx) {
    const term = args['term'];
    if (typeof term !== 'string' || term.trim() === '') {
      // 只校验、不读不写：满足 ImplementationArgError「副作用之前抛出」的契约。
      throw new ImplementationArgError('term 必须是非空字符串');
    }
    // 边界校验只有 shared.scanSessionEvents 一份：安全整数、≥1、发送者范围非空。
    const scan = scanSessionEvents(ctx, HISTORY_SCAN_LIMIT);
    if (!scan.ok) return { text: `${scan.reason}无法查「${term}」的本地词典。` };

    const entries = scan.events.filter(
      (event) =>
        isIncomingEvent(event) &&
        ctx.senderKeys.has(event.senderKey ?? '') &&
        !isRequestEvent(event) &&
        sameTerm(event.text, term),
    );
    const shown = entries.slice(-DISPLAY_LIMIT);

    const lines = shown.map((event) => `[${event.cursor}] ${event.text.slice(0, 200)}`);
    return {
      text:
        lines.length === 0
          ? `本地没查到「${term}」：当前会话的本地词典里没有这个词条。这只说明本地没有记录，不代表它不存在或有别的意思。`
          : `本地词典：找到「${term}」：\n${lines.join('\n')}`,
    };
  },
};
