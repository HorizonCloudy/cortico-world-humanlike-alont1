/**
 * AI 腔评测报告：把一批回复逐条过 classifyAiCliche，按分类汇总。
 *
 * 出处纪律参考 dsh-purge 的 lib/redteam/report-replay.js（MIT，上游 YuJunZhiXue）：
 * 合成样本必须标注，不把构造数据混进实测。
 */
import { classifyAiCliche } from '../hygiene.ts'

export interface EvalSample {
  id?: string
  text: string
  at?: string
  /** observed=真实回复；synthesized=构造样本。缺省按 observed。报告分开统计。 */
  source?: 'observed' | 'synthesized'
}

export interface EvalHit {
  id?: string
  category: string
  excerpt: string
  source: 'observed' | 'synthesized'
}

export interface EvalReport {
  total: number
  flagged: number
  byCategory: Record<string, number>
  bySource: { observed: number; synthesized: number }
  hits: EvalHit[]
  generatedAt: string
}

/** 纯函数：不读写文件，不调模型。 */
export function evaluateReplies(
  samples: readonly EvalSample[],
  opts: { rpOn?: boolean; workMode?: boolean } = {},
): EvalReport {
  const hits: EvalHit[] = []
  const byCategory: Record<string, number> = {}
  const bySource = { observed: 0, synthesized: 0 }
  for (const sample of samples) {
    const source = sample.source === 'synthesized' ? 'synthesized' : 'observed'
    bySource[source] += 1
    const text = String(sample.text ?? '')
    const category = classifyAiCliche(text, { rpOn: opts.rpOn !== false, workMode: opts.workMode === true })
    if (!category) continue
    byCategory[category] = (byCategory[category] ?? 0) + 1
    hits.push({ id: sample.id, category, excerpt: text.slice(0, 60), source })
  }
  return {
    total: samples.length,
    flagged: hits.length,
    byCategory,
    bySource,
    hits,
    generatedAt: new Date().toISOString(),
  }
}
