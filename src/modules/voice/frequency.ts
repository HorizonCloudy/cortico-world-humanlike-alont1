/**
 * 口风样本的频率分布诊断（纯函数，只读）。
 *
 * 用途：先看清楚真实样本里有没有高频虚词垄断，再决定要不要做「频率封顶」。
 * 本文件只算数与模拟权重，不写盘、不改口风卡、不进前缀、不影响任何生成路径。
 *
 * 口径来源：MaiBot weighted_sampling.py 的已核验结论——按出现次数线性映射到 [1, cap]，
 * 逐轮重算，防止高频句垄断；对短样本不稳定，所以这里只出诊断，不接抽样。
 * 上游 raw 源码不在本地，本实现按报告口径自写，不声称逐字移植。
 */

/** 与 voice/world.ts 的 FUNCTION_WORDS 保持同口径；测试里有护栏断言。 */
export const FREQUENCY_WORDS = ['就', '很', '了', '还', '其实', '毕竟', '嘛', '吧', '呀', '啊', '哈', '倒是', '反正'] as const

export interface FrequencyItem {
  word: string
  /** 含该词的样本句数（不是出现次数；与 distillPack 的 s.includes(w) 一致）。 */
  count: number
  /** 占样本总数百分比，四舍五入。 */
  pct: number
  /** 线性映射到 [1, cap] 的模拟权重（仅诊断展示，不参与任何抽样）。 */
  weight: number
}

export interface FrequencyReport {
  samples: number
  cap: number
  items: FrequencyItem[]
  /** 出现句数最高的词；用于判断是否存在高频垄断。 */
  top: string | null
}

/** 把 cap 收敛到 [1,5] 的整数；非法输入给默认 5。 */
export function clampCap(value: unknown, fallback = 5): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(1, Math.min(5, Math.round(n)))
}

/**
 * 线性映射：最低频次→1，最高频次→cap，中间线性插值。
 * 全部词频次相同（含全 0）时无法区分，一律给 1，避免凭空放大。
 */
export function simulatedWeight(count: number, min: number, max: number, cap: number): number {
  if (count <= 0 || max <= min) return 1
  const raw = 1 + ((count - min) / (max - min)) * (cap - 1)
  return Math.max(1, Math.min(cap, Math.round(raw * 100) / 100))
}

export function frequencyReport(samples: readonly string[], capInput: unknown = 5): FrequencyReport {
  const cap = clampCap(capInput)
  const total = samples.length
  // 数据文件可能被外部写坏；非字符串样本当空处理，不让整包诊断崩掉。
  const textSamples = samples.filter((s): s is string => typeof s === 'string')
  const counts = FREQUENCY_WORDS
    .map((word) => ({ word, count: textSamples.reduce((acc, s) => acc + (s.includes(word) ? 1 : 0), 0) }))
    .filter((x) => x.count > 0)

  if (!total || !counts.length) return { samples: total, cap, items: [], top: null }

  const values = counts.map((x) => x.count)
  const min = Math.min(...values)
  const max = Math.max(...values)
  const items = counts
    .sort((a, b) => b.count - a.count || FREQUENCY_WORDS.indexOf(a.word) - FREQUENCY_WORDS.indexOf(b.word))
    .map(({ word, count }) => ({
      word,
      count,
      pct: Math.round((count / total) * 100),
      weight: simulatedWeight(count, min, max, cap),
    }))

  return { samples: total, cap, items, top: items[0]?.word ?? null }
}

/** 把报告渲染成可读文本；纯展示，不写盘。 */
export function formatFrequencyReport(report: FrequencyReport): string {
  const head = `口风样本频率诊断：${report.samples} 句样本，权重封顶 ${report.cap}。`
  if (!report.items.length) {
    return `${head}\n没有可统计的口语虚词样本。先录入真实发言再来看分布。\n只读诊断：不改口风卡、不进前缀、不影响生成。`
  }
  const lines = report.items.map((it) => `- ${it.word}：${it.count} 句（${it.pct}%），模拟权重 ${it.weight.toFixed(2)}`)
  return [
    head,
    ...lines,
    `出现最多的是「${report.top}」。权重按句频线性映射到 [1, ${report.cap}]，仅供判断有没有高频垄断；短样本不稳定，不用于任何抽样。`,
    '只读诊断：不改口风卡、不进前缀、不影响生成。',
  ].join('\n')
}
