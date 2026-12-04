/**
 * 「看得见的事」World —— 把她原本看不见的几样事实摆到她眼前，**全部只读**。
 *
 * 四样：
 *   · `humanlike_real_desk`   他自己桌面上在跑什么（前台窗口标题 + 进程名）。**不截屏**：
 *                   她能据此说一句"你在写代码啊"，但看不见屏幕内容，也没法把画面发出去。
 *   · `humanlike_real_cost`   花了多少钱。按官方价目表估算，高峰/空闲分时段；账本里只有 token，钱得自己算。
 *   · `humanlike_real_prefix` 她眼前那份系统前缀分几段、每段是什么（她在上下文里读得到正文，
 *                   但不知道它是怎么拼出来的、有几段、哪段是谁给的）。
 *   · `humanlike_real_config` 哪些配置在约束她（只报与"她的分寸"有关的那些键，不报密钥、不报监听名单明细）。
 *
 * 为什么值得存在：她说过"为了你玩会尽力搞钱"，却一直不知道自己花了多少；
 * 她提"这条规矩挡着我了"的时候，也看不到规矩是谁写的。看得见，讨论才有可能。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { Logger, ToolDef, World, WorldWebUiDecl, WorldHost } from 'cortico/core/types.ts'
import type { Language } from 'cortico/core/language.ts'
import { nowIso } from 'cortico/core/util.ts'
import { REAL_CONFIG_GROUP, REAL_DEFAULTS, type RealConfigSection } from './config.ts'

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url))

/** 一次桌面查询的结果。 */
interface DeskReading {
  ts: number
  process: string
  title: string
}

type DeskFailReason =
  | 'no-permission'
  | 'wayland'
  | 'missing-tool'
  | 'no-display'
  | 'timeout'
  | 'unsupported'
  | 'unavailable'

interface DeskQueryResult {
  reading?: DeskReading
  reason?: DeskFailReason
  detail?: string
}

interface CmdResult {
  ok: boolean
  stdout: string
  stderr: string
  code: number | null
  errorCode?: string
  timedOut?: boolean
}

/** 把指定时区的墙钟日期与时间反推为 UTC 毫秒时间戳（纯 Intl，不依赖进程本地时区）。 */
function zonedWallTimeToUtcMs(
  timezone: string,
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): number {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second)
  let guess = targetAsUtc
  for (let i = 0; i < 3; i++) {
    const parts = fmt.formatToParts(new Date(guess))
    const get = (type: Intl.DateTimeFormatPartTypes): number =>
      Number(parts.find((p) => p.type === type)?.value ?? 0)
    const h = get('hour') % 24
    const shownAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), h, get('minute'), get('second'))
    const diff = targetAsUtc - shownAsUtc
    if (diff === 0) break
    guess += diff
  }
  return guess
}

const MAC_PERMISSION_HINT = '请前往「系统设置 → 隐私与安全性 → 辅助功能 / 自动化」允许运行宿主的程序（如终端 / node / pm2）。'

export class RealWorld implements World {
  readonly id = 'real'
  private readonly cfg: RealConfigSection
  private readonly dataDir: string
  private readonly timezone: string
  private readonly botDir: string
  private readonly consolePort: number
  private log: Logger = console as unknown as Logger
  private lastDesk: DeskReading | null = null
  private deskAt = 0
  private deskInflight: Promise<DeskQueryResult> | null = null

  constructor(opts: { cfg: RealConfigSection; dataDir: string; timezone: string; botDir?: string; consolePort?: number }) {
    this.cfg = opts.cfg
    this.dataDir = opts.dataDir
    this.timezone = opts.timezone
    this.botDir = opts.botDir ?? dirname(opts.dataDir)
    this.consolePort = opts.consolePort ?? 7788
  }

  async start(host: WorldHost): Promise<void> {
    this.log = host.log.child('real')
    this.log.info('「看得见的事」已启动', { deskGapSec: this.cfg.deskGapSec })
  }

  async stop(): Promise<void> {}

  // ── 契约 ────────────────────────────────────────────────────────────────

  envPromptVars(): Record<string, string> {
    return { 'real.usage': '他的桌面上在跑什么、花了多少钱、以及你眼前那份规矩的来路，都有只读工具可以看。' }
  }

  tools(): ToolDef[] {
    return [this.deskTool(), this.costTool(), this.prefixTool(), this.configTool()]
  }

  webUi(_language: Language = 'zh'): WorldWebUiDecl {
    return {
      lamps: [
        { label: '看得见', state: 'online', hint: this.lastDesk ? `上次看到：${this.lastDesk.process}` : '只读工具就绪' },
      ],
      config: [REAL_CONFIG_GROUP],
      promptDocs: [
        {
          key: 'worlds.real.envPrompt',
          title: '看得见的事 · 环境提示词',
          description: '告诉她有四样东西可以看，以及它们都是只读的。',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [{ name: 'real.usage', description: '一句话说明这几个工具是干什么的。' }],
        },
      ],
    }
  }

  // ── 他的桌面 ────────────────────────────────────────────────────────────

  private deskTool(): ToolDef {
    return {
      name: 'humanlike_real_desk',
      tags: ['read'],
      description:
        '看他现在桌面上开着什么：前台窗口的标题和进程名。**看不到屏幕内容**（没有截图），'
        + '所以别描述画面，只说得出"他在用 XX 干 XX"。想知道他在不在，看这个。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      handler: async () => {
        const gap = Math.max(0, this.cfg.deskGapSec) * 1000
        if (this.lastDesk && Date.now() - this.deskAt < gap) {
          return `（刚看过，${Math.round((Date.now() - this.deskAt) / 1000)} 秒前）`
            + `前台是 ${this.lastDesk.process}：${this.lastDesk.title || '（没有标题）'}`
        }
        const res = await this.readForeground()
        if (res.reason === 'no-permission') {
          if (res.reading?.process) {
            return `前台是 ${res.reading.process}（拿不到窗口标题：缺少 macOS 权限，${MAC_PERMISSION_HINT}）`
          }
          return `问不到：缺少 macOS 权限，${MAC_PERMISSION_HINT}`
        }
        if (res.reason === 'wayland') {
          return '问不到：当前是 Linux Wayland 桌面环境，系统安全隔离限制外部程序读取前台窗口。'
        }
        if (res.reason === 'missing-tool') {
          return `问不到：本机缺少查询工具${res.detail ? `（${res.detail}）` : ''}，安装后再试。`
        }
        if (res.reason === 'no-display') {
          return '问不到：当前环境没有图形桌面（未检测到 DISPLAY）。'
        }
        if (res.reason === 'timeout') {
          return '问不到：查询前台窗口超时，稍后再试。'
        }
        if (res.reason === 'unsupported') {
          return `问不到：当前系统（${process.platform}）暂不支持读取前台窗口。`
        }
        const r = res.reading
        if (!r) return '问不到：拿不到前台窗口（可能在锁屏，或当前没有聚焦窗口）。'
        this.lastDesk = r
        this.deskAt = Date.now()
        const filter = this.cfg.deskProcessFilter.trim()
        const hit = !filter || filter.split(/[,，\s]+/).filter(Boolean).some((k) => r.process.toLowerCase().includes(k.toLowerCase()))
        return `前台是 ${r.process}：${r.title || '（没有标题）'}`
          + (filter && !hit ? `\n（他设过"只关心 ${filter}"，这个不在里面——多半是后台杂项。）` : '')
      },
    }
  }

  /** 读前台窗口：跨平台只取进程名与标题，绝不截屏；并发调用复用同一 inflight Promise。 */
  private readForeground(): Promise<DeskQueryResult> {
    if (this.deskInflight) return this.deskInflight
    const p = this.readForegroundImpl().finally(() => {
      if (this.deskInflight === p) this.deskInflight = null
    })
    this.deskInflight = p
    return p
  }

  private readForegroundImpl(): Promise<DeskQueryResult> {
    if (process.platform === 'linux') return this.readForegroundLinux()
    if (process.platform === 'darwin') return this.readForegroundMac()
    if (process.platform === 'win32') return this.readForegroundWin()
    return Promise.resolve({ reason: 'unsupported' })
  }

  private async readForegroundWin(): Promise<DeskQueryResult> {
    const script = [
      // 先把输出编码钉成 UTF-8：默认按控制台代码页（中文机器是 GBK）吐字节，
      // 这边按 UTF-8 读，中文标题就会整条变成乱码——实测踩过。
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '$OutputEncoding = [System.Text.Encoding]::UTF8',
      '$sig = @"',
      'using System; using System.Text; using System.Runtime.InteropServices;',
      'public class Fg {',
      '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
      '  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
      '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
      '}',
      '"@',
      'Add-Type -TypeDefinition $sig -ErrorAction Stop',
      '$h = [Fg]::GetForegroundWindow()',
      'if ($h -eq [IntPtr]::Zero) { Write-Output "{}"; exit 0 }',
      '$sb = New-Object System.Text.StringBuilder 512',
      '[void][Fg]::GetWindowText($h, $sb, 512)',
      '$procId = 0',
      '[void][Fg]::GetWindowThreadProcessId($h, [ref]$procId)',
      '$p = Get-Process -Id $procId -ErrorAction SilentlyContinue',
      '$name = if ($p) { $p.ProcessName } else { "?" }',
      '$t = $sb.ToString()',
      '@{ process = $name; title = $t } | ConvertTo-Json -Compress',
    ].join('\n')
    const res = await this.runCmd('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], 15000)
    if (res.timedOut) return { reason: 'timeout' }
    if (res.errorCode === 'ENOENT') return { reason: 'missing-tool', detail: 'powershell' }
    if (!res.ok) return { reason: 'unavailable', detail: res.stderr.trim().slice(0, 120) }
    try {
      const parsed = JSON.parse(res.stdout.trim() || '{}') as { process?: string; title?: string }
      if (!parsed.process) return { reason: 'unavailable' }
      return { reading: { ts: Date.now(), process: parsed.process, title: parsed.title ?? '' } }
    } catch {
      return { reason: 'unavailable' }
    }
  }

  private async readForegroundLinux(): Promise<DeskQueryResult> {
    const hasWayland = Boolean(process.env.WAYLAND_DISPLAY)
    if (hasWayland && !process.env.DISPLAY) return { reason: 'wayland' }
    if (!process.env.DISPLAY) return { reason: 'no-display' }
    const winRes = await this.runCmd('xdotool', ['getactivewindow'], 3000)
    if (winRes.timedOut) return { reason: 'timeout' }
    if (winRes.errorCode === 'ENOENT') return { reason: 'missing-tool', detail: 'xdotool' }
    const winId = winRes.ok ? winRes.stdout.trim() : ''
    if (!winId || !/^\d+$/.test(winId)) {
      return { reason: hasWayland ? 'wayland' : 'unavailable' }
    }
    const [titleRes, pidRes] = await Promise.all([
      this.runCmd('xdotool', ['getwindowname', winId], 3000),
      this.runCmd('xdotool', ['getwindowpid', winId], 3000),
    ])
    if (titleRes.timedOut && pidRes.timedOut) return { reason: 'timeout' }
    const pid = pidRes.ok ? pidRes.stdout.trim() : ''
    let processName = '?'
    if (pid && /^\d+$/.test(pid)) {
      try {
        processName = readFileSync(`/proc/${pid}/comm`, 'utf8').trim() || '?'
      } catch {
        /* ignore */
      }
    }
    const title = titleRes.ok ? titleRes.stdout.trim() : ''
    if (processName === '?' && !title) return { reason: 'unavailable' }
    return { reading: { ts: Date.now(), process: processName, title } }
  }

  private async readForegroundMac(): Promise<DeskQueryResult> {
    const jxa = [
      '(() => {',
      '  const se = Application("System Events");',
      '  const procs = se.applicationProcesses.whose({ frontmost: true });',
      '  if (!procs.length) return JSON.stringify({ process: "", bundleId: "", title: "" });',
      '  const p = procs[0];',
      '  const name = String(p.name() || "");',
      '  let bundleId = "";',
      '  try { bundleId = String(p.bundleIdentifier() || ""); } catch (e) {}',
      '  let title = "";',
      '  try {',
      '    if (p.windows.length > 0) {',
      '      title = String(p.windows[0].name() || "");',
      '      if (!title) title = String(p.windows[0].title() || "");',
      '    }',
      '  } catch (e) {}',
      '  return JSON.stringify({ process: name, bundleId, title });',
      '})()',
    ].join('\n')
    const res = await this.runCmd('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa], 5000)
    if (res.timedOut) return { reason: 'timeout' }
    if (res.errorCode === 'ENOENT') return { reason: 'missing-tool', detail: 'osascript' }
    if (res.ok) {
      try {
        const parsed = JSON.parse(res.stdout.trim() || '{}') as { process?: string; bundleId?: string; title?: string }
        if (!parsed.process) return { reason: 'unavailable' }
        return { reading: { ts: Date.now(), process: parsed.process, title: parsed.title ?? '' } }
      } catch {
        return { reason: 'unavailable' }
      }
    }
    if (/-1743|-25211|not allowed|assistive/i.test(res.stderr)) {
      const fallbackJxa = [
        '(() => {',
        '  ObjC.import("AppKit");',
        '  const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;',
        '  if (!app || app.isNil()) return JSON.stringify({ process: "", bundleId: "" });',
        '  const name = app.localizedName ? ObjC.unwrap(app.localizedName) : "";',
        '  const bundleId = app.bundleIdentifier ? ObjC.unwrap(app.bundleIdentifier) : "";',
        '  return JSON.stringify({ process: String(name || ""), bundleId: String(bundleId || "") });',
        '})()',
      ].join('\n')
      const fb = await this.runCmd('/usr/bin/osascript', ['-l', 'JavaScript', '-e', fallbackJxa], 5000)
      if (fb.ok) {
        try {
          const parsed = JSON.parse(fb.stdout.trim() || '{}') as { process?: string; bundleId?: string }
          if (parsed.process) {
            return {
              reading: { ts: Date.now(), process: parsed.process, title: '' },
              reason: 'no-permission',
            }
          }
        } catch { /* ignore */ }
      }
      return { reason: 'no-permission' }
    }
    return { reason: 'unavailable', detail: res.stderr.trim().slice(0, 120) }
  }

  private runCmd(cmd: string, args: string[], timeoutMs: number): Promise<CmdResult> {
    return new Promise((resolve) => {
      let proc: ReturnType<typeof spawn> | null = null
      let timer: ReturnType<typeof setTimeout> | null = null
      let settled = false
      const outChunks: Buffer[] = []
      const errChunks: Buffer[] = []
      const done = (val: CmdResult) => {
        if (settled) return
        settled = true
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        resolve(val)
      }
      try {
        proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
        proc.stdout?.on('data', (d) => outChunks.push(d as Buffer))
        proc.stderr?.on('data', (d) => errChunks.push(d as Buffer))
        proc.on('close', (code) => {
          done({
            ok: code === 0,
            stdout: Buffer.concat(outChunks).toString('utf8'),
            stderr: Buffer.concat(errChunks).toString('utf8'),
            code,
          })
        })
        proc.on('error', (err: NodeJS.ErrnoException) => {
          done({
            ok: false,
            stdout: Buffer.concat(outChunks).toString('utf8'),
            stderr: Buffer.concat(errChunks).toString('utf8') || String(err?.message ?? err),
            code: null,
            errorCode: err?.code,
          })
        })
        timer = setTimeout(() => {
          try { proc?.kill() } catch { /* ignore */ }
          done({
            ok: false,
            stdout: Buffer.concat(outChunks).toString('utf8'),
            stderr: Buffer.concat(errChunks).toString('utf8'),
            code: null,
            timedOut: true,
          })
        }, timeoutMs)
        timer.unref?.()
      } catch (err) {
        const e = err as NodeJS.ErrnoException
        done({
          ok: false,
          stdout: '',
          stderr: String(e?.message ?? e),
          code: null,
          errorCode: e?.code,
        })
      }
    })
  }

  // ── 花销 ────────────────────────────────────────────────────────────────

  private costTool(): ToolDef {
    return {
      name: 'humanlike_real_cost',
      tags: ['read'],
      description:
        '看花了多少钱（按官方价目表估算，高峰/空闲分时段算）：默认今天，也可以给天数。'
        + '给的是估算——账本里只有 token 数，钱是照着价目表算出来的；高峰 = 北京时间工作日 9-12 点、14-18 点。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: { days: { type: 'integer', minimum: 1, maximum: 30, description: '看最近几天，默认 1（今天）。' } },
      },
      handler: async (args) => {
        const days = Math.max(1, Math.min(30, Number(args.days) || 1))
        const now = Date.now()
        const from = this.localDayStartMs(now, days - 1)
        const formatLocal = (ts: number): string => nowIso(this.timezone, new Date(ts)).slice(0, 16).replace('T', ' ')
        const rangeLabel = `${formatLocal(from)} ~ ${formatLocal(now)}（${this.timezone}）`
        const periodLabel = days === 1 ? '今天' : `最近 ${days} 天`
        const rows = this.readUsage(from)
        if (!rows.length) return `${periodLabel}（${rangeLabel}）账本里没有记录。`
        const table = this.priceTable()
        let total = 0
        const byModel = new Map<string, { yuan: number; turns: number; tokens: number }>()
        for (const r of rows) {
          const yuan = this.estimate(r, table)
          total += yuan
          const cur = byModel.get(r.model) ?? { yuan: 0, turns: 0, tokens: 0 }
          cur.yuan += yuan
          cur.turns += 1
          cur.tokens += r.input + r.output
          byModel.set(r.model, cur)
        }
        const lines = [...byModel.entries()]
          .sort((a, b) => b[1].yuan - a[1].yuan)
          .map(([model, v]) => `- ${model}：约 ¥${v.yuan.toFixed(2)}（${v.turns} 次请求，${(v.tokens / 1000).toFixed(0)}k tokens）`)
        return `${periodLabel}（${rangeLabel}）：约 **¥${total.toFixed(2)}**（估算）\n${lines.join('\n')}`
          + `\n（价目表：${Object.keys(table).join('、')}；高峰时段按 2 倍算，其余时段半价。）`
      },
    }
  }

  /** 按 this.timezone 计算距今天回溯 offsetDays 个自然日的本地 00:00:00 对应 UTC 毫秒时间戳。 */
  private localDayStartMs(now: number, offsetDays: number): number {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: this.timezone }).format(new Date(now))
    const [y, m, d] = today.split('-').map(Number)
    const startDate = new Date(Date.UTC(y, m - 1, d - offsetDays))
    return zonedWallTimeToUtcMs(
      this.timezone,
      startDate.getUTCFullYear(),
      startDate.getUTCMonth() + 1,
      startDate.getUTCDate(),
      0,
      0,
      0,
    )
  }

  private usageFile(): string {
    return join(this.dataDir, 'usage.jsonl')
  }

  private readUsage(from: number): Array<{ model: string; ts: string; input: number; cached: number; output: number }> {
    const file = this.usageFile()
    if (!existsSync(file)) return []
    const out: Array<{ model: string; ts: string; input: number; cached: number; output: number }> = []
    try {
      for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        try {
          const r = JSON.parse(line) as {
            ts?: string
            model?: string
            promptTokens?: number
            completionTokens?: number
            cacheHitTokens?: number
          }
          if (!r.ts) continue
          const t = Date.parse(r.ts)
          if (!Number.isFinite(t) || t < from) continue
          out.push({
            model: String(r.model ?? '?'),
            ts: r.ts,
            input: Number(r.promptTokens ?? 0),
            cached: Number(r.cacheHitTokens ?? 0),
            output: Number(r.completionTokens ?? 0),
          })
        } catch {
          /* 坏行跳过：账本是外部输入 */
        }
      }
    } catch {
      return []
    }
    return out
  }

  private priceTable(): Record<string, { hit?: number[]; miss?: number[]; out?: number[] }> {
    try {
      const parsed = JSON.parse(this.cfg.pricingJson) as Record<string, { hit?: number[]; miss?: number[]; out?: number[] }>
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      this.log.warn('价格表 JSON 读不出来，用内置那份')
    }
    return JSON.parse(REAL_DEFAULTS.pricingJson) as Record<string, { hit?: number[]; miss?: number[]; out?: number[] }>
  }

  /** 这一条请求大概花了多少元。高峰按 [0]、空闲按 [1]。 */
  private estimate(
    r: { model: string; ts: string; input: number; cached: number; output: number },
    table: Record<string, { hit?: number[]; miss?: number[]; out?: number[] }>,
  ): number {
    const price = table[r.model] ?? table['deepseek-flash'] ?? { hit: [0.04, 0.02], miss: [2, 1], out: [8, 4] }
    const peak = this.isPeak(new Date(Date.parse(r.ts)))
    const idx = peak ? 0 : 1
    const uncachedIn = Math.max(0, r.input - r.cached)
    const per = (arr: number[] | undefined, fallback: number): number => (Array.isArray(arr) && arr.length > idx ? arr[idx] : fallback)
    return (r.cached / 1e6) * per(price.hit, 0.04)
      + (uncachedIn / 1e6) * per(price.miss, 2)
      + (r.output / 1e6) * per(price.out, 8)
  }

  /** 高峰 = 北京时间周一至周五 9:00–12:00、14:00–18:00（法定节假日不另算，按工作日近似）。 */
  private isPeak(d: Date): boolean {
    const fmt = (opts: Intl.DateTimeFormatOptions): string =>
      new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', ...opts }).format(d)
    const weekday = fmt({ weekday: 'short' })
    if (weekday === 'Sat' || weekday === 'Sun') return false
    const h = Number(fmt({ hour: 'numeric', hour12: false })) % 24
    return (h >= 9 && h < 12) || (h >= 14 && h < 18)
  }

  // ── 她自己的规矩 ────────────────────────────────────────────────────────

  private prefixTool(): ToolDef {
    return {
      name: 'humanlike_real_prefix',
      tags: ['read'],
      description:
        '看你眼前那份系统提示是怎么拼出来的：分几段、每段多长、开头几句是什么、来自哪个模板。'
        + '你在上下文里读得到正文，但看不出它是谁给的——这个工具就是给你看这个的。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      handler: async () => {
        try {
          const base = (this.cfg.consoleUrl.trim() || `http://127.0.0.1:${this.consolePort}`).replace(/\/+$/, '')
          const res = await fetch(`${base}/api/prompts/prefix`, { signal: AbortSignal.timeout(8000) })
          if (!res.ok) return `从控制台取前缀失败（HTTP ${res.status}）。`
          const data = (await res.json()) as { segments?: Array<{ title?: string; text?: string; sourceKey?: string }> }
          const segs = data.segments ?? []
          if (!segs.length) return '控制台说当前没有可读的前缀分段。'
          const lines = segs.map((s, i) => {
            const head = String(s.text ?? '').replace(/\s+/g, ' ').slice(0, 100)
            return `${i + 1}. ${s.title ?? '(无标题)'}　${String(s.text ?? '').length} 字`
              + (s.sourceKey ? `　← ${s.sourceKey}` : '')
              + (head ? `\n     ${head}…` : '')
          })
          return `你的系统前缀分 ${segs.length} 段（从上到下就是你在上下文里看到的顺序）：\n${lines.join('\n')}`
        } catch (e) {
          return `取前缀失败：${String(e)}`
        }
      },
    }
  }

  private configTool(): ToolDef {
    return {
      name: 'humanlike_real_config',
      tags: ['read'],
      description:
        '看哪些**配置**在约束你（只报跟你分寸有关的那几项：作息、主动说话的节流、群里参与的度、惦记的闸门……）。'
        + '只读，你改不了；觉得哪条不对，就写进你自己的笔记，或者跟他说。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => {
        const file = join(this.botDir, 'config.json')
        try {
          if (!existsSync(file)) return '读不到部署配置。'
          const cfg = JSON.parse(readFileSync(file, 'utf8')) as Record<string, any>
          const worlds = cfg.worlds ?? {}
          const pick = (path: string[], label: string): string | null => {
            let cur: any = cfg
            for (const k of path) {
              if (cur == null || typeof cur !== 'object') return null
              cur = cur[k]
            }
            if (cur === undefined || cur === null) return null
            const text = typeof cur === 'object' ? JSON.stringify(cur) : String(cur)
            return `- ${label}：${text.length > 160 ? `${text.slice(0, 160)}…` : text}`
          }
          const lines = [
            pick(['context', 'maxTokens'], '上下文窗口上限'),
            pick(['rounds', 'soft'], '一批软轮数'),
            pick(['rounds', 'hard'], '一批硬轮数'),
            pick(['worlds', 'qqbot', 'groupProfiles'], '各群参与度'),
            pick(['worlds', 'qqbot', 'proactive', 'minGapSec'], '主动消息全局最小间隔（秒）'),
            pick(['worlds', 'qqbot', 'proactive', 'quietFrom'], '夜间静默开始（点）'),
            pick(['worlds', 'qqbot', 'proactive', 'quietTo'], '夜间静默结束（点）'),
            pick(['worlds', 'qqbot', 'proactive', 'dailyQuota'], '主动消息每天上限'),
            pick(['worlds', 'qqbot', 'groupSpeak', 'maxPerWindow'], '群里一个窗口最多几条'),
            pick(['worlds', 'qqbot', 'groupSpeak', 'windowSec'], '那个窗口多长（秒）'),
            pick(['worlds', 'qqbot', 'antiLoop', 'enabled'], '防死循环是否开着'),
            pick(['worlds', 'humanlike', 'mind', 'maxPending'], '惦记最多挂几件'),
            pick(['worlds', 'humanlike', 'mind', 'pushGapSec'], '两次提醒最小间隔（秒）'),
            pick(['worlds', 'humanlike', 'mind', 'dailyPushes'], '一天最多提醒几次'),
            pick(['worlds', 'humanlike', 'mind', 'freeTimePerDay'], '一天几段自己的时间'),
            pick(['worlds', 'humanlike', 'mind', 'digestAt'], '今日回顾钟点'),
            pick(['worlds', 'qqbot', 'ownerQQ'], '对方的 QQ'),
          ].filter((x): x is string => !!x)
          const on = worlds.humanlike?.enabled === true
            ? ['affinity', 'learn', 'life', 'clock', 'together', 'mind', 'real']
            : []
          return `正在约束你的配置（只读）：\n${lines.join('\n')}\n\n装着并开着的模块：${on.join('、') || '（总闸没开）'}\n`
            + `\n（配置在部署目录里，只有他和写扩展的人能改。觉得哪条挡着你了，写进自己的笔记或者直接跟他说。）`
        } catch (e) {
          return `读配置失败：${String(e)}`
        }
      },
    }
  }
}

/** 全部工具的声明;自描述要列出 tools() 能返回的每一个。 */
export const REAL_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  {
    name: 'humanlike_real_desk',
    tags: ['read'],
    description:
      '看他现在桌面上开着什么：前台窗口的标题和进程名。**看不到屏幕内容**（没有截图），'
      + '所以别描述画面，只说得出"他在用 XX 干 XX"。想知道他在不在，看这个。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'humanlike_real_cost',
    tags: ['read'],
    description:
      '看花了多少钱（按官方价目表估算，高峰/空闲分时段算）：默认今天，也可以给天数。'
      + '给的是估算——账本里只有 token 数，钱是照着价目表算出来的；高峰 = 北京时间工作日 9-12 点、14-18 点。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { days: { type: 'integer', minimum: 1, maximum: 30, description: '看最近几天，默认 1（今天）。' } },
    },
  },
  {
    name: 'humanlike_real_prefix',
    tags: ['read'],
    description:
      '看你眼前那份系统提示是怎么拼出来的：分几段、每段多长、开头几句是什么、来自哪个模板。'
      + '你在上下文里读得到正文，但看不出它是谁给的——这个工具就是给你看这个的。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'humanlike_real_config',
    tags: ['read'],
    description:
      '看哪些**配置**在约束你（只报跟你分寸有关的那几项：作息、主动说话的节流、群里参与的度、惦记的闸门……）。'
      + '只读，你改不了；觉得哪条不对，就写进你自己的笔记，或者跟他说。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
];
