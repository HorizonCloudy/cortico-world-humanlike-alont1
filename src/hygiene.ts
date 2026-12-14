import type { OutputTap } from 'cortico/core/types.ts'

export interface HygieneDeps {
  isRpBoostOn: () => boolean
  sceneMode: () => 'group' | 'work' | 'private'
  isGroupCold: (threshold?: number) => boolean
  hasCopiedSample: (reply: string) => boolean
  recordOutboundRound: (hasText: boolean) => void
  onFootprint?: (kind: 'qzone' | 'file' | 'sticker' | 'draw', summary: string) => void
}

// 面板、重复校准和即时提醒共用短提示。即时提醒只选明确话术。
const TIPS: Record<string, string> = {
  '判词/账本腔': '回应对方最在意的那件事就好。',
  '网感套梗': '想想这事究竟哪里好笑，照自己的口气说。',
  '对称套路/客服词': '有具体想法就从那里开口。',
  '说话前摇/表态': '省下说话前摇，接着刚才那件事聊。',
  '无实体免责腔': '聊到能力时照实说。对方只是撒娇时，无实体之类的解释可以省下。',
  '网文旁白': '网文心理旁白腔可以换成你会直接发出去的那句话。',
  '夹杂英文副词': '英文普通副词用你顺口的说法就好。',
  '序号清单腔': '要讲步骤就留着序号清单，闲聊时随口聊就好。',
  '客服/总结腔': '对方刚才哪句话让你有感触？从那里接。',
}
const READBACK = /(?:根据(?:查询|读取|搜索|返回)结果|已为您(?:查询|读取|发送)|查询到以下|工具返回|文件内容如下|结果显示)/

// 先遮掉引文和代码，再截取样本。截断的代码块和长引文也不能算作角色的话。
function ownWords(text: string): string {
  return text.slice(0, 1600)
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/^[ \t]*>[^\n]*/gm, ' ')
    .replace(/“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)|"[^"\n]*(?:"|$)|`[^`\n]*(?:`|$)/g, ' ')
    .trim()
}

/** 只用明显话术打断下一轮。动作、反问、偶尔列举或夹英文只供复盘和可选校准。 */
function obviousCliche(text: string): string | null {
  if (/这笔我记下了|这条我记下了.{0,8}(?:后续|随时|接下来)/.test(text)) return '判词/账本腔'
  if (/^我回你一句短的[:：。]/.test(text)) return '说话前摇/表态'
  if (/稳稳(?:地)?接住(?:你(?:的(?:情绪|感受|难过|委屈))?|这份情绪)(?=[，。？！、～…,.!?\s]|$)|希望对你有帮助/.test(text))
    return '对称套路/客服词'
  if (/我理解你的感受|有什么(?:我可以|需要我)帮/.test(text)) return '客服/总结腔'
  if (/我(?:毕竟)?只是(?:一段代码|个AI)/.test(text)) return '无实体免责腔'
  return null
}

export function chatStyleTip(reply: string, calibrating = false): string {
  const text = ownWords(reply)
  return calibrating
    ? detectAiCliche(text.slice(0, 80), { rpOn: true, workMode: false })
    : renderTip(obviousCliche(text))
}

/** 避免上一句的聊天提醒影响本轮排错、代码、翻译和格式要求。 */
export function skipChatStyle(text: string): boolean {
  const msg = text.trim()
  return !msg || msg.length > 600 ||
    /^(?:[!/#]|diff --git |Traceback )|```|代码|报错|堆栈|调试|排查/m.test(msg) ||
    /写成清单|分(?:步骤|[二三四五六七八九十\d]+步)|列.{0,5}(?:步骤|清单|要点)|(?:只要|只给|给我|返回|输出).{0,12}(?:命令|代码|json|表格)/i.test(msg) ||
    /(?:^|帮我|帮忙|请|麻烦|先|把).{0,10}(?:翻译|润色|改写|总结|照抄|原样复述|写[一份封篇个段])/m.test(msg)
}

export function detectAiCliche(latest: string, opts: { rpOn: boolean; workMode: boolean }): string {
  return renderTip(classifyAiCliche(latest, opts))
}

function renderTip(kind: string | null): string {
  return kind && TIPS[kind] ? '## 聊天语感\n' + TIPS[kind] : ''
}

export interface ClicheHitRecord {
  at: string
  kind: string
  excerpt: string
}

/** 识别 AI 腔分类标签（供 Studio 复盘统计；未命中返回 null）。 */
export function classifyAiCliche(latest: string, opts: { rpOn: boolean; workMode: boolean }): string | null {
  if (!latest || opts.workMode) return null
  latest = ownWords(latest)
  const clear = obviousCliche(latest)
  if (clear) return clear
  if (/(?:这句|这条|这话|这波|那句|算)我认|这页翻过去了/.test(latest)) return '判词/账本腔'
  if (/排面拉满|瞬间破功|画风破功|直接拿捏|狠狠拿捏|情绪价值拉满/.test(latest)) return '网感套梗'
  if (/(?:不仅.{1,12}更|一方面.{1,15}另一方面|赋能|闭环|底层逻辑|显著提升|如果您想|未来可期|温柔以待)/.test(latest)) return '对称套路/客服词'
  if (/^(?:简单说|直说吧|重说|那我也认真说)[:：。]/.test(latest) || /(?:你教我，我记着|学到了，记下)/.test(latest)) return '说话前摇/表态'
  if (/(?:我没手没|给不了你.{0,8}人|没有实体|只是一段代码|只是个AI|这点我得老实讲)/.test(latest)) return '无实体免责腔'
  if (/^(?:……|\.{3})我.{1,8}[了]。|我愣了三秒|顿了三秒/.test(latest)) return '网文旁白'
  if (/\b(?:overnight|actually|basically|anyway|literally)\b/i.test(latest) &&
      !/论文|删|单词|副词|这[个句]?词|翻译|英文|意思|拼写|语法|例句/.test(latest)) return '夹杂英文副词'
  if (/(?:^|\n)\s*(?:1\.|①|第一[，,、]|首先[，,、])/.test(latest)) return '序号清单腔'
  if (/(?:非常抱歉|谢谢你的夸奖|不管怎样[，,]|总而言之|总的来说)/.test(latest)) return '客服/总结腔'
  return null
}

/** 长文同时出现几种固定写法时才提醒。 */
export function hasStackedLongProseSignals(text: string): boolean {
  if (!text || text.length < 120) return false
  let signals = 0
  if (/——/.test(text)) signals += 1
  if (/(?:不是.{1,14}而是|不仅.{1,14}更|并非.{1,14}而是)/.test(text)) signals += 1
  if ((text.match(/(?:^|\n)\s*[-•*]\s+/g) ?? []).length >= 3) signals += 1
  if (/(?:归根结底|说到底|意义在于|温柔|生活本身)/.test(text)) signals += 1
  return signals >= 2
}

/** 独立管理输出监听、表达纠偏与复读/AI 腔统计，与 World 总装生命周期解耦。 */
export class OutputHygiene {
  private readonly recentReplies: string[] = []
  private readonly _recentHits: ClicheHitRecord[] = []
  private roundTextBuf = ''
  private _aiClicheHits = 0
  private lastRoundUsedReadTool = false
  private lastRoundLongProseWarn = false

  constructor(private readonly deps: HygieneDeps) {}

  get aiClicheHits(): number {
    return this._aiClicheHits
  }

  recentHits(): ClicheHitRecord[] {
    return [...this._recentHits]
  }

  clearRecentHits(): void {
    this._recentHits.length = 0
  }

  private pushHit(kind: string, excerpt: string): void {
    this._recentHits.push({ at: new Date().toISOString(), kind, excerpt: excerpt.slice(0, 48) })
    if (this._recentHits.length > 10) this._recentHits.shift()
  }

  styleFatigueHint(quiet = false): string {
    const latest = this.recentReplies[this.recentReplies.length - 1] ?? ''
    const rpOn = this.deps.isRpBoostOn()
    const mode = this.deps.sceneMode()
    if (mode === 'work') return ''
    if (quiet) return rpOn ? chatStyleTip(latest) : ''
    const clicheHint = detectAiCliche(latest, { rpOn, workMode: false })
    if (clicheHint) return clicheHint
    if (this.lastRoundUsedReadTool && READBACK.test(latest)) {
      return '## 聊天语感\n刚才有点像念说明书。挑对方在意的结果讲就好。'
    }
    if (this.lastRoundLongProseWarn) {
      return '## 长文轻自检（humanizer）\n哪处细节最值得留下？从那儿写。'
    }
    if (this.deps.hasCopiedSample(latest)) {
      return '## 聊天语感\n刚才那句和例句很像。这回换你自己的说法。'
    }
    if (this.deps.isGroupCold(2)) {
      return '## 群里的动静\n刚才那几句没人接，先听听别人说什么也挺好。'
    }
    const qThreshold = 2
    if (this.recentReplies.length >= qThreshold) {
      const lastQ = this.recentReplies.slice(-qThreshold)
      if (lastQ.every((s) => /[?？]$/.test(s))) {
        return '## 最近的语气\n刚才连着用了问号。想把话接下去，也可以把反问句换成自己的看法。'
      }
    }
    if (this.recentReplies.length >= 3) {
      const last3 = this.recentReplies.slice(-3)
      const heads = last3.map((s) => s.slice(0, 2))
      if (heads[0] && heads[0].length === 2 && heads[0] === heads[1] && heads[1] === heads[2]) {
        return `## 最近的语气\n刚才连着几句都用「${heads[0]}」开头了。`
      }
    }
    return ''
  }

  createOutputTap(delegate?: OutputTap): OutputTap {
    let roundSawDelta = false
    let roundCalledReadTool = false
    return {
      onEvent: (event) => {
        delegate?.onEvent(event)
        const ev = event as {
          type?: string
          text?: unknown
          delta?: unknown
          name?: unknown
          toolName?: unknown
          item?: { type?: string; status?: string; name?: unknown; arguments?: unknown; content?: Array<{ text?: unknown }> }
        }
        if (ev.type === 'tool_call') {
          const toolName = typeof ev.name === 'string' ? ev.name : typeof ev.toolName === 'string' ? ev.toolName : ''
          if (toolName && !/sticker/i.test(toolName) && !/(?:^|_)send(?:_|$)|reply/i.test(toolName)) roundCalledReadTool = true
        }
        if (ev.type === 'response.output_text.delta' && typeof ev.delta === 'string' && ev.delta) {
          roundSawDelta = true
          this.roundTextBuf += ev.delta
        }
        if (ev.type === 'response.output_item.done' && ev.item) {
          if (ev.item.type === 'function_call' && (ev.item.status === undefined || ev.item.status === 'completed')) {
            const name = typeof ev.item.name === 'string' ? ev.item.name : ''
            if (name && !/sticker/i.test(name) && !/(?:^|_)send(?:_|$)|reply/i.test(name)) roundCalledReadTool = true
            emitFootprintIfMatched(name, this.deps.onFootprint)
            if (/(?:^|_)send(?:_|$)|reply/i.test(name) && typeof ev.item.arguments === 'string') {
              try {
                const parsed = JSON.parse(ev.item.arguments) as Record<string, unknown>
                const sent = typeof parsed.text === 'string'
                  ? parsed.text
                  : typeof parsed.message === 'string'
                    ? parsed.message
                    : typeof parsed.content === 'string'
                      ? parsed.content
                      : ''
                if (sent) this.roundTextBuf += (this.roundTextBuf ? '\n' : '') + sent
              } catch { /* ignore malformed json */ }
            }
          } else if (ev.item.type === 'message' && !roundSawDelta && Array.isArray(ev.item.content)) {
            const txt = ev.item.content.map((c) => (typeof c.text === 'string' ? c.text : '')).join('')
            if (txt) this.roundTextBuf += (this.roundTextBuf ? '\n' : '') + txt
          }
        }
        if (ev.type === 'text' || ev.type === 'text_delta' || ev.type === 'content') {
          const chunk = typeof ev.text === 'string' ? ev.text : typeof ev.delta === 'string' ? ev.delta : ''
          if (chunk) {
            if (ev.type === 'text_delta') roundSawDelta = true
            this.roundTextBuf += chunk
          }
        }
      },
      externalizes: (event) => delegate?.externalizes?.(event) ?? false,
      onRoundEnd: () => {
        delegate?.onRoundEnd?.()
        const raw = this.roundTextBuf.trim()
        const cleaned = raw.replace(/\s+/g, ' ').trim()
        this.roundTextBuf = ''
        roundSawDelta = false
        this.lastRoundUsedReadTool = roundCalledReadTool
        roundCalledReadTool = false
        if (cleaned.length >= 2) {
          this.deps.recordOutboundRound(true)
          const stored = ownWords(raw.includes('\n') ? raw : cleaned).slice(0, 80)
          const opts = { rpOn: this.deps.isRpBoostOn(), workMode: this.deps.sceneMode() === 'work' }
          const hitKind = classifyAiCliche(stored, opts)
          if (hitKind) {
            this._aiClicheHits += 1
            this.pushHit(hitKind, stored)
          } else if (this.lastRoundUsedReadTool && READBACK.test(stored)) {
            this._aiClicheHits += 1
            this.pushHit('工具回执念说明书', stored)
          }
          this.lastRoundLongProseWarn = hasStackedLongProseSignals(raw)
          if (this.lastRoundLongProseWarn) {
            this.pushHit('长文弱信号叠加', stored)
          }
          this.recentReplies.push(stored)
          if (this.recentReplies.length > 5) this.recentReplies.shift()
        }
      },
      onAbort: (reason) => {
        delegate?.onAbort?.(reason)
        this.roundTextBuf = ''
        roundSawDelta = false
        this.lastRoundUsedReadTool = roundCalledReadTool
        roundCalledReadTool = false
      },
    }
  }
}

function emitFootprintIfMatched(
  toolName: string,
  emit?: (kind: 'qzone' | 'file' | 'sticker' | 'draw', summary: string) => void,
): void {
  if (!emit || !toolName) return
  const low = toolName.toLowerCase()
  if (low.includes('qzone_post')) emit('qzone', '刚发了一条 QQ 空间说说')
  else if (low.includes('read_file')) emit('file', '刚读过一份 QQ 文件')
  else if (low.includes('send_file')) emit('file', '刚给别人发了份 QQ 文件')
  else if (low.includes('sticker_save')) emit('sticker', '刚收藏了张新表情包')
  else if (low.includes('draw')) emit('draw', '刚画了张图')
}
