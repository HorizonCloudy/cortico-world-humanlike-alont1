/**
 * 前缀健康体检：检查过长自定义提示词、强硬禁令堆叠、模板双重束缚与高频噪声模块组合。
 * 纯函数，不读写任何状态，供 Studio 预览与 CLI 体检脚本共用。
 */
import type { HumanlikeModuleName } from './config.ts'

/** 常驻自定义段的建议上限（字）。 */
export const PROMPT_TARGET_CHARS = 600
/** 强硬禁令/指令词；命中达到 4 处即提示。 */
const BAN_WORDS = /(?:绝不|不许|禁止|严禁|必须按照|不得)/g
const BAN_HITS_LIMIT = 4
/** 方括号分段模板，如 [优先级-问题-所在点-修复方案-代价]。 */
const SEGMENT_TEMPLATE = /\[[^\]]{2,15}-[^\]]{2,15}\]/

export interface PromptHealthInput {
  /** 自定义提示词正文（custom.json 或配置项）。 */
  customPrompt: string
  /** 已启用自定义模块渲染后的文本（含 ## 标题与范围标签）。 */
  customSections: string
  /** 当前启用的子模块 id。 */
  enabledIds: readonly HumanlikeModuleName[]
}

/** 返回人话警示列表；空数组表示健康。 */
export function auditPromptHealth(opts: PromptHealthInput): string[] {
  const warnings: string[] = []
  const combined = `${opts.customPrompt}\n${opts.customSections}`.trim()
  if (combined.length > PROMPT_TARGET_CHARS) {
    warnings.push(`自定义提示词与模块共 ${combined.length} 字（偏长，建议控制在 ${PROMPT_TARGET_CHARS} 字内），过长容易让模型说话发干或像念说明书。`)
  }
  const banHits = (combined.match(BAN_WORDS) ?? []).length
  if (banHits >= BAN_HITS_LIMIT) {
    warnings.push(`自定义提示词里包含 ${banHits} 处强硬禁令/指令词，容易引发模型过拟合；禁用词建议交给 OutputTap 后置哨兵，前缀只写正向人设。`)
  }
  if (SEGMENT_TEMPLATE.test(combined)) {
    warnings.push('检测到方括号分段模板（如 [xxx-xxx]），容易和日常人设产生双重束缚，建议仅在明确要求汇报时再启用。')
  }
  if (opts.enabledIds.includes('real') && opts.enabledIds.includes('clock')) {
    warnings.push('同时开启了 real 与 clock：消息头已带时间戳，日常聊天若觉上下文偏重可按需关闭。')
  }
  return warnings
}
