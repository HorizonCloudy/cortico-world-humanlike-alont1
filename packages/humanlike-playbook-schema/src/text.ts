/** 壳与工坊共用的展示文案：同一个跳过原因在两处显示同一句中文。 */
import type { SkipReason } from './plan.ts'

/**
 * SkipReason 的中文文案。壳的拒绝回执与工坊的预览都从这里取，
 * 不各写一份；要改措辞只改这里。
 */
export const SKIP_REASON_TEXT: Record<SkipReason, string> = {
  disabled: '已停用',
  unauthorized: '未授权',
  when_unmatched: '触发条件不满足',
  except_matched: '排除条件命中',
  unknown_trigger: '未知触发词',
  unknown_channel: '未知注入通道',
  conflict_lost: '冲突组未选中',
  requires_unmet: '依赖模块未挂载',
  duplicate_prompt: '提示词重复合并',
}

/**
 * 依赖未满足时给用户看的完整说明：一句「暂时无法加载」加可执行的解决办法。
 * 面板与回执共用，不各写一份文案。
 */
export function requiresUnmetHint(moduleId: string, missing: readonly string[]): string {
  const names = missing.length === 0 ? '（未知）' : missing.join('、')
  return (
    `模块 ${moduleId} 暂时无法加载：缺少依赖 ${names}。` +
    `解决办法：先启用并授权 ${names}，确认它们的触发条件成立；` +
    `不需要 ${moduleId} 时也可以在面板里停用它。`
  )
}
