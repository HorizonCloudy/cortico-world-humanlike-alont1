/**
 * 破坏性操作的授权账本：谁在什么时候执行了什么、成功没有。
 *
 * 思路参考 dsh-purge 的 lib/drill-grant.js（MIT，上游 YuJunZhiXue）：
 * 授权必须落盘、原子写、精确清理。这里用追加式 JSONL，滚动保留最近若干条，
 * 只记动作与结果，不记聊天原文。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface ConsentEntry {
  at: string
  action: string
  detail: string
  ok: boolean
}

const FILE = 'consent-ledger.jsonl'
const MAX_BYTES = 256 * 1024
const KEEP_LINES = 1000

export function consentLedgerPath(rootDir: string): string {
  return join(rootDir, FILE)
}

/** 追加一条授权记录；文件超过上限时只保留最近 KEEP_LINES 行。 */
export function appendConsent(rootDir: string, entry: Omit<ConsentEntry, 'at'> & { at?: string }): ConsentEntry {
  const full: ConsentEntry = {
    at: entry.at ?? new Date().toISOString(),
    action: entry.action,
    detail: entry.detail,
    ok: entry.ok,
  }
  mkdirSync(rootDir, { recursive: true })
  const file = consentLedgerPath(rootDir)
  appendFileSync(file, JSON.stringify(full) + '\n', 'utf8')
  try {
    if (statSync(file).size > MAX_BYTES) {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
      const tmp = `${file}.tmp.${process.pid}`
      writeFileSync(tmp, lines.slice(-KEEP_LINES).join('\n') + '\n', 'utf8')
      renameSync(tmp, file)
    }
  } catch { /* 滚动失败不影响这次记录 */ }
  return full
}

/** 读最近 limit 条；坏行跳过，文件不存在返回空数组。 */
export function readConsent(rootDir: string, limit = 50): ConsentEntry[] {
  const file = consentLedgerPath(rootDir)
  if (!existsSync(file)) return []
  const out: ConsentEntry[] = []
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line) continue
    try {
      const parsed = JSON.parse(line) as ConsentEntry
      if (parsed && typeof parsed.action === 'string') out.push(parsed)
    } catch { /* 坏行跳过 */ }
  }
  return out.slice(-Math.max(1, limit))
}
