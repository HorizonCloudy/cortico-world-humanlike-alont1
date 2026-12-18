/**
 * 预审实现目录：实现 id → 它真正需要的权限。纯数据，不含任何可执行内容。
 *
 * 壳与工坊都从这张表取，不各抄一份；包内文件绝不被 import/eval/vm，
 * 这张表只供静态校验器判断未知实现与缺权限。
 */
import type { ImplementationInfo } from './types.ts'

/**
 * 内置实现表。新增实现时只改这里。
 * 权限名是宿主能力面里的稳定标识，改动属于契约变更。
 */
export const BUILTIN_IMPLEMENTATIONS: ReadonlyMap<string, ImplementationInfo> = new Map([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
  // 主动联系：只登记意图，不发送；真正发送由壳的调度器统一判定（B 级）。
  ['builtin.proactive_intent', { permissions: ['proactive.contact'] }],
])
