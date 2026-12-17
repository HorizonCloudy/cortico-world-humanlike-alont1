/**
 * 预审实现目录：包只能绑定这里登记过的实现。
 * 包自报的权限不作数；校验器按这里的权限清单核定（ImplementationInfo.permissions）。
 * 权限清单的唯一来源是共享包的 BUILTIN_IMPLEMENTATIONS，本文件不另写一份。
 */
import { BUILTIN_IMPLEMENTATIONS } from 'humanlike-playbook-schema';
import type { ImplementationInfo } from 'humanlike-playbook-schema';
import type { WorldHost } from 'cortico/core/types.ts';

/** 执行实现时可用的宿主事实；不含模型，也不含网络。 */
export interface ImplementationContext {
  readonly host: WorldHost;
}

export interface ImplementationResult {
  readonly text: string;
}

/** 参数不合法：由实现自己判定，壳把它转成失败回执。 */
export class ImplementationArgError extends Error {
  override readonly name = 'ImplementationArgError';
}

export interface RegisteredImplementation extends ImplementationInfo {
  readonly id: string;
  readonly description: string;
  run(args: Readonly<Record<string, unknown>>, ctx: ImplementationContext): Promise<ImplementationResult>;
}

/** 权限面只认共享实现表；缺项直接抛错，不静默降级成空权限。 */
function sharedPermissions(id: string): readonly string[] {
  const info = BUILTIN_IMPLEMENTATIONS.get(id);
  if (info === undefined) throw new Error(`共享实现表缺少 ${id}`);
  return info.permissions ?? [];
}

/**
 * 本地词典：只在当前会话的事件库里查词，不联网、不读别的会话。
 * 权限名与行为一一对应：dictionary.read_current_session。
 */
const LOCAL_DICTIONARY: RegisteredImplementation = {
  id: 'builtin.local_dictionary',
  description: '在当前会话事件里查一个词，返回命中片段；不联网、不读其他会话。',
  permissions: sharedPermissions('builtin.local_dictionary'),
  async run(args, ctx) {
    const term = args['term'];
    if (typeof term !== 'string' || term.trim() === '') {
      throw new ImplementationArgError('term 必须是非空字符串');
    }
    const hits = ctx.host.store.grep({ keyword: term, context: 0, limit: 5 });
    const lines = hits.flatMap((hit) => hit.events.map((event) => `[${event.cursor}] ${event.text.slice(0, 200)}`));
    return {
      text: lines.length === 0
        ? `本地词典：当前会话没有找到「${term}」。`
        : `本地词典：找到「${term}」：\n${lines.join('\n')}`,
    };
  },
};

const ALL: readonly RegisteredImplementation[] = [LOCAL_DICTIONARY];

export const IMPLEMENTATIONS: ReadonlyMap<string, RegisteredImplementation> = new Map(
  ALL.map((implementation) => [implementation.id, implementation] as const),
);

// 共享表登记了实现，壳就必须有对应运行时；缺一个在加载期就失败，不让包在校验通过后运行时落空。
for (const id of BUILTIN_IMPLEMENTATIONS.keys()) {
  if (!IMPLEMENTATIONS.has(id)) throw new Error(`共享实现表里的 ${id} 没有运行时实现`);
}

/** 交给共享校验器的权限面；与 IMPLEMENTATIONS 同源，不另写一份。 */
export const IMPLEMENTATION_INFOS: ReadonlyMap<string, ImplementationInfo> = IMPLEMENTATIONS;
