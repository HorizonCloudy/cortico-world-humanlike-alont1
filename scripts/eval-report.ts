/**
 * AI 腔评测报告 CLI（只读输入，不调模型）。
 *
 * 用法：npx tsx scripts/eval-report.ts <replies.jsonl> [out.json]
 * 每行一个样本：{ "id": "r1", "text": "...", "at": "...", "source": "observed" | "synthesized" }
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { evaluateReplies, type EvalSample } from '../src/eval/report.ts'

const input = process.argv[2]
if (!input) {
  console.error('用法：npx tsx scripts/eval-report.ts <replies.jsonl> [out.json]')
  process.exit(2)
}

const samples: EvalSample[] = []
let badLines = 0
for (const line of readFileSync(input, 'utf8').split(/\r?\n/)) {
  if (!line.trim()) continue
  try {
    const parsed = JSON.parse(line) as EvalSample
    if (typeof parsed?.text === 'string') samples.push(parsed)
    else badLines += 1
  } catch {
    badLines += 1
  }
}

const report = evaluateReplies(samples)
const out = process.argv[3]
if (out) writeFileSync(out, JSON.stringify(report, null, 2) + '\n', 'utf8')

console.log(`样本 ${report.total} 条（实测 ${report.bySource.observed} / 构造 ${report.bySource.synthesized}），命中 ${report.flagged} 条。`)
for (const [category, count] of Object.entries(report.byCategory).sort((a, b) => b[1] - a[1])) {
  console.log(`- ${category}: ${count}`)
}
if (badLines) console.log(`跳过无法解析的行：${badLines}`)
if (out) console.log(`报告已写入 ${out}`)
