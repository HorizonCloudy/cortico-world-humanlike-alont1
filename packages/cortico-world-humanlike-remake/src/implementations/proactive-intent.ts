/**
 * 主动联系意图：包唯一的「想联系」入口。
 *
 * 它只登记意图（内容、时机偏好、理由），不发送：调度器才是唯一持有 pushEvent 的一方，
 * 静默时段、间隔、额度、退避与去重因此不可能被包绕开。
 *
 * 权限清单只从共享实现表取（builtin.proactive_intent → proactive.contact，B 级）：
 * 工坊与壳用同一张表，同一个包在两边都能通过校验。
 */
import type { RegisteredImplementation } from '../registry.ts';
import { parseProactiveDeclaration } from '../proactive/declaration.ts';
import { ImplementationArgError, permissionsOf, registerProactive } from './shared.ts';

export const PROACTIVE_INTENT: RegisteredImplementation = {
  id: 'builtin.proactive_intent',
  description:
    '声明一次主动联系的意图（内容、时机偏好、理由）。只登记、不发送；由壳的调度器在静默时段外、间隔与额度允许时统一发送。',
  permissions: permissionsOf('builtin.proactive_intent'),
  async run(args, ctx) {
    // 先校验、后登记：参数错误必须在任何写入之前抛出。
    const parsed = parseProactiveDeclaration(args);
    if (!parsed.ok) throw new ImplementationArgError(parsed.reason);
    // 登记收口与 feeling 的闲置唤醒共用一份（shared.registerProactive）。
    return registerProactive(ctx, parsed.value);
  },
};
