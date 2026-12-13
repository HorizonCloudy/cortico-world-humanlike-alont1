/**
 * 持久化 JSON 安全读写工具：
 * - readJsonSafe：文件不存在返回 fallback；JSON 解析失败时先改名备份原文件并打印告警，再返回 fallback。
 * - writeJsonAtomic：确保父目录存在，写临时文件后原子 rename；遇 Windows 常见锁冲突（EPERM/EBUSY/EACCES）同步退避重试，失败清理残余临时文件。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { JsonLossError, projectJson } from './safety/json-safe.ts'

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4))

export function readJsonSafe<T>(filePath: string, fallback: () => T, label?: string): T {
  if (!existsSync(filePath)) return fallback()
  let text: string
  try {
    text = readFileSync(filePath, 'utf8')
  } catch (err) {
    console.warn(`[humanlike] 读取 ${label ?? filePath} 失败，已回退默认状态: ${String(err)}`)
    return fallback()
  }
  try {
    return JSON.parse(text) as T
  } catch {
    let stamp = Date.now()
    while (existsSync(`${filePath}.corrupt-${stamp}`)) stamp++
    const backup = `${filePath}.corrupt-${stamp}`
    let backedUp = false
    try {
      renameSync(filePath, backup)
      backedUp = true
    } catch {
      /* ignore backup rename failure */
    }
    const name = label ?? filePath
    if (backedUp) {
      console.warn(`[humanlike] ${name} JSON 解析失败，已备份损坏文件到 ${backup} 并回退默认状态`)
    } else {
      console.warn(`[humanlike] ${name} JSON 解析失败（未能备份到 ${backup}），已回退默认状态`)
    }
    return fallback()
  }
}

export function writeJsonAtomic(filePath: string, data: unknown, indent = 2): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`
  let projected: unknown
  try {
    projected = projectJson(data)
  } catch (error) {
    if (error instanceof JsonLossError) throw new Error(`${filePath} 状态含无法无损序列化的值：${error.message}`)
    throw error
  }
  const payload = JSON.stringify(projected, null, indent) + '\n'
  try {
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    let lastErr: unknown
    for (let attempt = 0; attempt <= 3; attempt++) {
      try {
        renameSync(tmp, filePath)
        return
      } catch (err) {
        lastErr = err
        const code = (err as NodeJS.ErrnoException | null)?.code
        if (attempt < 3 && code && RETRYABLE_RENAME_CODES.has(code)) {
          Atomics.wait(SLEEP_BUF, 0, 0, 30 * (attempt + 1))
          continue
        }
        throw err
      }
    }
    throw lastErr
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
      try { unlinkSync(tmp) } catch { /* ignore cleanup error */ }
    }
    throw err
  }
}

export interface DebouncedJsonWriter {
  schedule(data: unknown): void
  flush(): void
  readonly pending: boolean
}

/**
 * 进程内 writer 注册表：只供故障面板诊断各 writer 的 pending 状态。
 * 纯内存态，读它不会写任何磁盘文件。
 */
const writerRegistry: Array<{ filePath: string; writer: DebouncedJsonWriter }> = []

/** 返回所有已注册 writer 的 pending 快照（只读内存态，不产生状态文件）。 */
export function pendingWriters(): ReadonlyArray<{ filePath: string; pending: boolean }> {
  return writerRegistry.map(({ filePath, writer }) => ({ filePath, pending: writer.pending }))
}

/**
 * Shared debounced JSON persistence. The latest scheduled snapshot is written atomically;
 * timers are unref'ed and flush() cancels the timer and writes immediately.
 */
export function createDebouncedJsonWriter(filePath: string, delayMs = 300, indent = 2): DebouncedJsonWriter {
  let timer: ReturnType<typeof setTimeout> | null = null
  let latest: unknown
  let hasPending = false

  const flush = (): void => {
    if (timer) clearTimeout(timer)
    timer = null
    if (!hasPending) return
    const snapshot = latest
    hasPending = false
    try {
      writeJsonAtomic(filePath, snapshot, indent)
      latest = undefined
    } catch (error) {
      // Keep the latest state retryable after transient disk errors.
      latest = snapshot
      hasPending = true
      throw error
    }
  }

  const writer: DebouncedJsonWriter = {
    schedule(data: unknown): void {
      latest = data
      hasPending = true
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        try { flush() } catch (error) { console.warn(`[humanlike] 写入 ${filePath} 失败: ${String(error)}`) }
      }, Math.max(0, delayMs))
      timer.unref?.()
    },
    flush,
    get pending() { return hasPending },
  }
  writerRegistry.push({ filePath, writer })
  return writer
}

// ── intent 参数脱敏 ────────────────────────────────────────────────────────
// 集中实现，任何意图日志写入都走这里；明文密钥绝不落盘。
const SENSITIVE_KEY = /(?:token|password|passwd|secret|api[_-]?key|authorization|bearer|credential|cookie|session|private[_-]?key)/i
/** 值内出现的 Bearer/JWT/常见密钥串，整段替换为掩码，避免散落原文。 */
const INLINE_SECRET = /(\bbearer\s+|\bsk-|\beyJ[A-Za-z0-9_-]{6,}|ghp_[A-Za-z0-9]{10,}|xox[baprs]-)[A-Za-z0-9._~+/=-]*/gi
const REDACTED = '<redacted>'
const SERIALIZE_FAILED = '<redacted:serialize-failed>'

function redactValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return value.replace(INLINE_SECRET, REDACTED)
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return SERIALIZE_FAILED
  seen.add(value)
  if (Array.isArray(value)) return value.map((item) => redactValue(item, seen))
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY.test(key) ? REDACTED : redactValue(item, seen)
  }
  return out
}

/**
 * 递归掩码敏感键与值内 token；遇到 BigInt / 循环引用等无法 JSON.stringify 的值，
 * 整值兜底为 '<redacted:serialize-failed>'，绝不抛错、绝不把原文落到日志里。
 */
export function sanitizeIntent(value: unknown): unknown {
  try {
    JSON.stringify(value)
  } catch {
    return SERIALIZE_FAILED
  }
  return redactValue(value, new WeakSet<object>())
}
