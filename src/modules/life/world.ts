/**
 * 生活状态 World。
 *
 * 真人被叫到时，背景里总有个「正在做的事」。这个世界给她一条自己的时间线：
 * 这会儿在干嘛、心情如何、精力好不好、今天遇到了什么小事。
 *
 * 状态是**时间驱动**的，不依赖消息事件（World 也收不到消息）：
 * every `tick()` 按当前时间推进一次，`envPromptVars()` 在每次拼系统前缀前先 tick，
 * 所以她每次开口时看到的都是此刻的状态。
 *
 * 落盘在 `<dataDir>/life.json`。
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EventEnvelope, ToolDef, World, WorldWebUiDecl, WorldHost } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts'
import { nowIso } from 'cortico/core/util.ts';
import { chatSpeaker, chatText } from '../../chat-events.ts';
import { LIFE_CONFIG_GROUP, type LifeConfigSection } from './config.ts';
import { createDebouncedJsonWriter, readJsonSafe, type DebouncedJsonWriter } from '../../store-util.ts'
import type { RhythmScheduler } from '../../rhythm.ts'
import type { CrossWorldAggregator } from '../../cross-world.ts'
import { DEFAULT_TIERS, type AffinityConfigSection } from '../affinity/config.ts';
import { isInboundChatMessage, normalizeAccountId, tierOf } from '../affinity/world.ts';
import {
  CHAINS, MOODS, activitiesFor, ENERGY_HIGH, ENERGY_LOW,
  TONE_OF, TONE_FALLBACK, energyModifier,
  type Weighted, type EventChain,
} from './content.ts';
import { computeUtility, type UtilityResult } from './utility.ts';

/** 环境提示词模板。role=envPrompt 的声明缺了就不进系统前缀，所以必须在 console() 里报出来。 */
const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

export interface LifeEvent {
  text: string;
  at: number;
  /** 它由哪条链引出（种子事件没有这个字段） */
  from?: string;
}

export interface LifeState {
  activity: string;
  mood: string;
  /** 0~1 */
  energy: number;
  events: LifeEvent[];
  activityUntil: number;
  moodUntil: number;
  day: string;
  updatedAt: number;
  energyAt?: number;
  eventCheckAt?: number;
  /**
   * 上次主动找人是什么时候。**必须落盘**：只挂在实例上的话，每次重启闸门都从零开始，
   * 第一分钟内就可能推一条"你想起他了"，防骚扰的间隔等于不存在。
   */
  lastReachAt?: number;
  /** 上次主动找那个人是什么时候，同上。 */
  lastFavoredReachAt?: number;
  /** 自动搭话的最近概率判定，包括未选中的情况。 */
  lastReachAttemptAt?: number;
  lastFavoredReachAttemptAt?: number;
}

interface ReachTarget { qq: string; score: number; silentHours: number; isFavored: boolean }

/** 按权重抽一个。 */
function pick(list: readonly Weighted[], exclude?: string): string {
  const pool = list.length > 1 && exclude ? list.filter(([t]) => t !== exclude) : list;
  const total = pool.reduce((a, x) => a + x[1], 0);
  let r = Math.random() * total;
  for (const [v, w] of pool) {
    r -= w;
    if (r <= 0) return v;
  }
  return pool[0]![0];
}

const minutes = (n: number): number => n * 60_000;
const round2 = (n: number): number => Math.round(n * 100) / 100;

interface PrivateTurn { at: number; pauseUntil: number; source: string }

const ROOM_KEY = /(?:^|[.:])(?:group|guild|channel|room|discuss)(?:[.:]|$)/i;
const QQ_ID = /^[1-9]\d{4,11}$/;

/** 私聊键和裸账号查同一个对象。群号即使和账号相同也不能成为收件人。 */
function privateId(raw: unknown): string | null {
  const key = normalizeAccountId(raw);
  if (!key || ROOM_KEY.test(key)) return null;
  return normalizeAccountId(key.replace(/^(?:qq(?:bot)?[.:])?(?:private|c2c|dm)[.:]/i, ''));
}

function privateTurnId(event: EventEnvelope): string | null {
  if (!isInboundChatMessage(event) || ROOM_KEY.test(event.senderKey ?? '')) return null;
  const meta = event.meta ?? {};
  for (const value of [meta.conv, meta.target]) {
    if (value && typeof value === 'object' && ROOM_KEY.test(String((value as { kind?: unknown }).kind))) return null;
  }
  if (ROOM_KEY.test(String(meta.message_type))) return null;
  if (event.source === 'qqbot' || event.source === 'qq') {
    if (String(meta.message_type) === '1' || Number(meta.group_id) > 0) return null;
    const conv = meta.conv as { kind?: unknown; id?: unknown } | undefined;
    // 仅有发言人字段不能证明是私聊，群消息同样会携带发言人信息。
    if (!event.senderKey && !/^(?:0|private|c2c|dm)$/i.test(String(conv?.kind ?? meta.message_type))) return null;
    const sender = chatSpeaker(meta);
    const id = privateId(event.senderKey ?? sender);
    if (!id || !QQ_ID.test(id) || (sender && sender !== id)) return null;
    if (conv?.id !== undefined && String(conv.id) !== id) return null;
    return id;
  }
  return privateId(meta.user_id ?? event.senderKey ?? chatSpeaker(meta));
}

/** 只认本人明确的收尾，避免把“她说晚安”“先忙完了”之类误判为勿扰。 */
function pauseMs(text: string): number {
  const parts = text.replace(/\[(?:图片|表情|动图)[^\]]*\]/g, '')
    .split(/[，,。！!~～.…\n]/u).map(s => s.trim()).filter(Boolean);
  let last = parts.pop() ?? '';
  if (/^(?:回头聊|晚点再聊|明天见|明天聊|拜拜|宝宝|宝贝)[啦哈哦啊呀]*$/u.test(last)) last = parts.pop() ?? '';
  if (/^那?我?先?去?忙(?:一?会儿?)?[了啦哈哦啊]*$/u.test(last)) return minutes(120);
  if (/^(?:先|现在|暂时)?(?:不要|别)再?来?(?:打扰|烦|吵|找|联系)我?[了啦哈哦啊]*$/u.test(last)
    || /^(?:(?:宝宝|宝贝|那)?(?:晚安)+(?:宝宝|宝贝)?|那?我?要?先?去?睡觉?了)[啦哈哦啊呀]*$/u.test(last)) {
    return minutes(480);
  }
  return 0;
}

export class LifeWorld implements World {
  readonly id = 'life';
  private state: LifeState;
  private host: WorldHost | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** 主动搭话的慢节拍 */
  private reachTimer: ReturnType<typeof setInterval> | null = null;
  /** 上次主动找人是什么时候（进程内记着，够了就不再烦） */
  private lastReachAt: number | null = null;
  /** 上次主动找那个人是什么时候 */
  private lastFavoredReachAt: number | null = null;
  private lastReachAttemptAt: number | null = null;
  private lastFavoredReachAttemptAt: number | null = null;
  private lastFavoredHeardAt: number | null = null;
  /** 只在内存保留最新私聊的时间、收尾截止时间及平台，不保存聊天原文。 */
  private readonly privateTurns = new Map<string, Map<string, PrivateTurn>>();
  private heardCursor?: number;
  private pendingReach: Promise<void> = Promise.resolve();
  private reaching = false;
  private dirty = false;
  private readonly file: string;
  private readonly writer: DebouncedJsonWriter
  private readonly rhythm?: RhythmScheduler
  private readonly crossWorld?: CrossWorldAggregator
  /** 好感度账本，用来挑"想找谁" */
  private readonly affinityFile: string;

  constructor(private readonly opts: { cfg: LifeConfigSection; dataDir: string; timezone: string; affinityCfg?: AffinityConfigSection; rhythm?: RhythmScheduler; crossWorld?: CrossWorldAggregator; moodOverride?: () => string | null; onReachOut?: (info: { target: string; isFavored: boolean }) => void; desireProvider?: (target?: string) => { boost: number; cue: string; pocketId?: string }; isOthersTalking?: () => boolean }) {
    this.file = join(opts.dataDir, 'life.json');
    this.affinityFile = join(opts.dataDir, 'affinity.json');
    this.writer = createDebouncedJsonWriter(this.file, 500, 1)
    this.rhythm = opts.rhythm
    this.crossWorld = opts.crossWorld
    this.state = this.load() ?? this.fresh();
    this.tick();
  }

  private now(): Date {
    return new Date(nowIso(this.opts.timezone).slice(0, 19));
  }

  // ── 持久化 ──────────────────────────────────────────────────────────────

  private load(): LifeState | null {
    const raw = readJsonSafe<unknown>(this.file, () => null, 'life.json')
    if (raw && typeof raw === 'object') {
      const s = raw as LifeState
      if (typeof s.activity === 'string' && typeof s.mood === 'string') {
        s.events ??= []
        s.energy = typeof s.energy === 'number' ? s.energy : 0.8
        this.lastReachAt = typeof s.lastReachAt === 'number' ? s.lastReachAt : null
        this.lastFavoredReachAt = typeof s.lastFavoredReachAt === 'number' ? s.lastFavoredReachAt : null
        this.lastReachAttemptAt = typeof s.lastReachAttemptAt === 'number' ? s.lastReachAttemptAt : null
        this.lastFavoredReachAttemptAt = typeof s.lastFavoredReachAttemptAt === 'number' ? s.lastFavoredReachAttemptAt : null
        return s
      }
    }
    return null
  }

  /** Schedule a debounced, atomic snapshot; stop() calls flush() to force the final write. */
  private markDirty(): void {
    this.dirty = true
    this.state.updatedAt = Date.now()
    this.state.lastReachAt = this.lastReachAt ?? undefined
    this.state.lastFavoredReachAt = this.lastFavoredReachAt ?? undefined
    this.state.lastReachAttemptAt = this.lastReachAttemptAt ?? undefined
    this.state.lastFavoredReachAttemptAt = this.lastFavoredReachAttemptAt ?? undefined
    if (this.host) this.writer.schedule(this.state)
  }

  private flush(): void {
    if (!this.dirty && !this.writer.pending) return
    this.dirty = false
    this.state.updatedAt = Date.now()
    this.state.lastReachAt = this.lastReachAt ?? undefined
    this.state.lastFavoredReachAt = this.lastFavoredReachAt ?? undefined
    this.state.lastReachAttemptAt = this.lastReachAttemptAt ?? undefined
    this.state.lastFavoredReachAttemptAt = this.lastFavoredReachAttemptAt ?? undefined
    this.writer.schedule(this.state)
    try { this.writer.flush() } catch (error) {
      this.host?.log.warn(`生活状态落盘失败: ${String(error)}`)
    }
  }

  /** 备份导入前调用：把旧状态落盘，避免 500ms 缓冲在导入后覆盖新文件。 */
  flushPending(): void {
    this.flush()
  }

  /** 备份恢复后重读磁盘；下一次 tick 再决定要不要落盘。 */
  reload(): void {
    const next = this.load()
    if (next) this.state = next
    this.tick()
  }

  // ── 状态推进 ────────────────────────────────────────────────────────────

  private fresh(): LifeState {
    const now = Date.now();
    const d = this.now();
    return {
      activity: pick(activitiesFor(d, this.opts.cfg.profile, this.opts.cfg.customActivities)),
      mood: pick(MOODS),
      // 起始精力偏高：她本来就精神头足，不该一开局就是半累不累的样子
      energy: round2(0.72 + Math.random() * 0.24),
      events: [],
      activityUntil: now + minutes(this.randInterval('activity')),
      moodUntil: now + minutes(this.randInterval('mood')),
      day: d.toDateString(),
      updatedAt: now,
    };
  }

  private randInterval(kind: 'activity' | 'mood'): number {
    const c = this.opts.cfg;
    const [lo, hi] = kind === 'activity'
      ? [c.activityMinMinutes, c.activityMaxMinutes]
      : [c.moodMinMinutes, c.moodMaxMinutes];
    return lo + Math.random() * Math.max(0, hi - lo);
  }

  /**
   * 精力随一天怎么走。
   *
   * 整体是往上抬的：她本来就是个精神头足的人，「累」是例外而不是底色。
   * 半夜仍然会犯困——那是她作息烂，不是没精神——但掉的幅度收窄了，
   * 而且一个白天足够回补。原来凌晨掉 0.0025、白天只涨 0.0006，
   * 白天的涨幅还低于 0.005 的落地阈值，等于几乎不回血。
   */
  private energyDrift(hour: number): number {
    if (hour >= 3 && hour < 7) return -0.0018;   // 后半夜犯困
    if (hour >= 7 && hour < 10) return 0.0014;   // 早上回血最快
    if (hour >= 10 && hour < 24) return 0.0009;  // 白天稳稳地涨
    return -0.0008;                              // 0-2 点，开始扛不住
  }

  /** 推进时间。该换就换，返回此刻的状态。 */
  tick(): LifeState {
    const now = Date.now();
    const d = this.now();
    const s = this.state;
    let changed = false;

    // 跨天：清掉昨天的小事，睡一觉精力回来一些
    const today = d.toDateString();
    if (s.day !== today) {
      s.day = today;
      s.events = [];
      s.energy = round2(Math.min(1, s.energy + 0.4));
      changed = true;
    }

    if (now >= s.activityUntil) {
      s.activity = pick(activitiesFor(d, this.opts.cfg.profile, this.opts.cfg.customActivities), s.activity);
      s.activityUntil = now + minutes(this.randInterval('activity'));
      changed = true;
    }

    if (now >= s.moodUntil) {
      s.mood = pick(MOODS, s.mood);
      s.moodUntil = now + minutes(this.randInterval('mood'));
      changed = true;
    }

    // 精力漂移：整体偏高点。她本来就该是有精神的那种人，
    // 「累」是例外不是常态，所以半夜掉的幅度也收窄了。
    const hour = d.getHours();
    const drift = this.energyDrift(hour);
    const elapsedMinutes = Math.max(0, (now - (s.energyAt ?? now)) / 60_000);
    const nextEnergy = Math.max(0.05, Math.min(1, s.energy + drift * elapsedMinutes));
    s.energyAt = now;
    if (Math.abs(nextEnergy - s.energy) >= 0.00001) { s.energy = Math.round(nextEnergy * 10000) / 10000; changed = true; }
    if (!s.eventCheckAt || now - s.eventCheckAt >= Math.max(1000, this.opts.cfg.tickMs)) {
      s.eventCheckAt = now;
      if (this.maybeGrowEvent(now)) changed = true;
    }

    if (changed) this.markDirty();
    return s;
  }

  /** 面板读取已确定的模拟状态，不重抽活动、不推进事件。 */
  snapshot(): { activity: string; mood: string; energy: number; tone: string } {
    const s = this.state;
    const { activity, energy } = s;
    const mood = this.opts.moodOverride?.() || s.mood;

    const sleep = /睡死|睡着了|午睡|入眠|赖床/.test(activity);
    const base = Object.entries(TONE_OF).find(([k]) => mood.startsWith(k))?.[1] ?? TONE_FALLBACK;
    const mod = energyModifier(energy);
    return {
      activity,
      mood,
      energy,
      tone: sleep ? '（在睡，被吵醒会含含糊糊）' : mod ? `${base}；${mod}` : base,
    };
  }

  /**
   * 今天的小事怎么长出来：
   * 1) 上一条还「没走完」（有后续但还没引出）→ 按概率引出后续，形成因果链；
   * 2) 否则按概率起一个新的种子。
   */
  private maybeGrowEvent(now: number): boolean {    const s = this.state;
    const cfg = this.opts.cfg;
    if (s.events.length >= cfg.maxEventsPerDay) return false;
    if (Math.random() >= cfg.eventChance) return false;

    const last = s.events[s.events.length - 1];
    // 试着续上一条链
    if (last && last.from === undefined) {
      const chain = CHAINS.find((c: EventChain) => c.seed === last.text);
      if (chain?.follow?.length) {
        const link = chain.follow[Math.floor(Math.random() * chain.follow.length)]!;
        s.events.push({ text: link.text, at: now, from: chain.seed });
        if (link.mood) { s.mood = link.mood; s.moodUntil = now + minutes(this.randInterval('mood')); }
        return true;
      }
    }
    // 起个新的种子，避免和今天已有的重复
    const fresh = CHAINS.filter((c) => !s.events.some((e) => e.text === c.seed));
    if (!fresh.length) return false;
    const chain = fresh[Math.floor(Math.random() * fresh.length)]!;
    s.events.push({ text: chain.seed, at: now });
    return true;
  }

  /** 外部记一笔（她自己在对话里遇到了什么事） */
  addEvent(text: string): boolean {
    const t = text.trim();
    if (!t) return false;
    const s = this.state;
    if (s.events.some((e) => e.text === t)) return false;
    s.events.push({ text: t, at: Date.now() });
    while (s.events.length > this.opts.cfg.maxEventsPerDay) s.events.shift();
    this.markDirty();
    return true;
  }

  // ── 文本 ────────────────────────────────────────────────────────────────

  /** 此刻该用什么语气说话。这是「非人感」的解药：光报心情没用，得说清它表现在哪。 */
  tone(): string {
    const s = this.state;
    // 睡着的时候「随便聊」撑不住——先看是不是在睡
    if (/睡死|睡着了|午睡|入眠|赖床/.test(s.activity)) {
      return '刚被吵醒，反应慢半拍。困得睁不开眼，含糊地应一声也好。';
    }
    // 真实情绪（内在情绪 / 心境余韵）优先于模拟心情；映射不到就回落到模拟心情。
    const mood = this.opts.moodOverride?.() || s.mood;
    const base = Object.entries(TONE_OF).find(([k]) => mood.startsWith(k))?.[1] ?? TONE_FALLBACK;
    const mod = energyModifier(s.energy);
    // 防止「困/懒/丧」与「精力充足」在同一句里自相矛盾
    if (mod && s.energy > ENERGY_HIGH && /困|懒|丧|提不起劲/.test(base)) return base;
    return mod ? `${base}；${mod}` : base;
  }

  /** 写进系统前缀的一段。 */
  toPromptBlock(preview = false): string {
    const s = preview ? this.state : this.tick();
    const energyLabel = /睡死|睡着了|午睡|入眠|赖床/.test(s.activity) ? '睡意还没散' : s.energy < ENERGY_LOW ? '犯困没电' : s.energy > ENERGY_HIGH ? '精神不错' : '状态正常';
    return [
      `- 当前状态：${energyLabel}。`,
      `- 说话语气：${this.tone()}`,
    ].join('\n');
  }

  // ── World 契约 ──────────────────────────────────────────────────────────

  previewPromptVars(): Promise<Record<string, string>> {
    return this.promptVars(true)
  }

  envPromptVars(): Promise<Record<string, string>> {
    return this.promptVars(false)
  }

  private async promptVars(preview: boolean): Promise<Record<string, string>> {
    const block = this.toPromptBlock(preview)
    if (!preview && Date.now() - this.state.updatedAt > 5 * 60_000) this.markDirty()
    const trace = await this.crossWorld?.today(this.host)
    const crossWorldLine = trace?.available && trace.timeline.length ? `\n${trace.lifeSummary}` : ''
    return { 'life.block': `${block}${crossWorldLine}` }
  }

  tools(): ToolDef[] {
    return [this.nowTool(), this.setTool(), this.addEventTool(), this.tickTool(), this.reachTool(), this.utilityTool()];
  }

  /** 只读诊断，解释由头和打扰成本，不单独触发推送。 */
  private utilityTool(): ToolDef {
    return {
      ...LIFE_UTILITY_DECL,
      handler: async (args) => {
        const s = this.state;
        const source = String(args.source ?? 'contact').trim() || 'contact';
        const rawSalience = Number(args.salience);
        const salience = Number.isFinite(rawSalience) ? Math.min(1, Math.max(0, rawSalience)) : 0.5;

        let minutesSinceUser: number | null = null;
        if (typeof args.minutesSinceUser === 'number' && Number.isFinite(args.minutesSinceUser)) {
          minutesSinceUser = Math.max(0, args.minutesSinceUser);
        } else {
          const favoredAt = this.lastFavoredHeardAt ?? 0;
          let anyAt = favoredAt;
          for (const bySource of this.privateTurns.values()) {
            for (const { at } of bySource.values()) anyAt = Math.max(anyAt, at);
          }
          if (anyAt > 0) minutesSinceUser = Math.max(0, (Date.now() - anyAt) / 60_000);
        }
        const hoursSinceProactive = this.lastReachAt
          ? Math.max(0, (Date.now() - this.lastReachAt) / 3_600_000) : null;

        const result = computeUtility({
          source,
          salience,
          minutesSinceUser,
          hoursSinceProactive,
          busy: args.busy === true,
          sleeping: /睡死|已睡|睡着了|入眠/.test(s.activity),
          quiet: this.rhythm?.status().quietNow ?? false,
          unanswered: typeof args.unanswered === 'number' && Number.isFinite(args.unanswered)
            ? Math.max(0, Math.floor(args.unanswered)) : 0,
          bypassRecentChat: /^(thread|memory|promise)$/.test(source),
        });
        const lines = result.terms.map((t) => `  · ${t.label} ${t.value >= 0 ? '+' : ''}${t.value.toFixed(2)}`);
        return `${result.reason}\n结论：${result.ok ? '值得开口' : `先别开口（${result.code}）`}。\n逐项：\n${lines.join('\n')}\n`
          + '这只是解释，不会真的发消息；发不发仍由你的作息、静默和频率闸门决定。';
      },
    };
  }

  private reachSendHint(id: string): string {
    const src = this.lastPrivateTurn(id)?.source;
    if (src === 'qq') return `使用已启用的 QQ 工具私聊 private:${id}（不可用就略过，不要改发到群里或其他平台）`;
    if (src) return `使用当前 ${src} 渠道的发送工具联系 ${id}`;
    return `在确认私聊对象和渠道后联系 ${id}，不确定就略过`;
  }

  /** 手动起个念（也用来自查：忽然想找谁说句话）。 */
  private reachTool(): ToolDef {
    return {
      name: 'humanlike_life_reach',
      description:
        '忽然想找某个人说句话。想不起该找谁时用它，它会按交情和"多久没聊"给你一个对象。'
        + '真有具体的事才联系，没话想说就跳过，别编造经历。',
      tags: ['read'],
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      handler: async () => {
        if (!await this.refreshHeardAt()) return '本次无法确认最近的交流时间，请稍后再查。';
        const t = this.pickReachTarget();
        if (t) {
          const hours = t.silentHours < 24
            ? `${Math.round(t.silentHours)} 小时`
            : `${Math.round(t.silentHours / 24)} 天`;
          return `可选对象 ${t.qq}：${this.relationship(t)}；${Number.isFinite(t.silentHours) ? `距记录中的上次交流 ${hours}` : '未记录上次交流时间'}。\n`
            + `要说就${this.reachSendHint(t.qq)}。没话想说就跳过，别编造经历。`;
        }
        return '没有符合当前交情和交流间隔条件的对象。';
      },
    };
  }

  webUi(_language: Language = 'zh'): WorldWebUiDecl {
    // 灯每 500ms 重取一次，所以这里显示的就是"此刻"的心情。
    // 用 snapshot() 而不是 tick()：前者无副作用。
    const snap = this.snapshot();
    const energy = Math.round(snap.energy * 100);
    return {
      // 第一颗灯恒为 online：这条链路是时间驱动的，没有"断开"这回事，
      // 挂上心情才算说了有用的话。
      lamps: [
        { label: '心情', state: 'online', hint: snap.mood },
        { label: '在干嘛', state: 'online', hint: snap.activity },
        { label: '精力', state: 'online', hint: `${energy}%` },
      ],
      badges: [
        { label: '心情', value: snap.mood, tone: 'on' },
        { label: '在干嘛', value: snap.activity, tone: 'plain' },
        { label: '精力', value: `${energy}%`, tone: energy < 35 ? 'off' : 'plain' },
      ],
      config: [LIFE_CONFIG_GROUP],
      promptDocs: [
        {
          key: 'worlds.life.envPrompt',
          title: '生活状态 · 环境提示词',
          description: '把她的时间线写进系统前缀：这会儿在干嘛、心情、今天遇到的事。',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [{ name: 'life.block', description: '此刻的状态块（在干嘛／心情／精力／今天的小事）。' }],
        },
      ],
    };
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.privateTurns.clear();
    this.heardCursor = undefined;
    this.tick();
    // 只有正式挂载才保存初始状态。单纯构造、预览或估算开销无需建档。
    this.markDirty();
    // 她自己往前走，不靠消息触发
    this.timer = setInterval(() => {
      try { this.tick(); } catch (e) { host.log.warn(`生活状态推进失败: ${String(e)}`); }
    }, this.opts.cfg.tickMs);
    // 别让这个定时器拖住进程退出
    this.timer.unref?.();

    // 主动性的检查：单独一个更慢的节拍
    this.reachTimer = setInterval(() => {
      void this.maybeReachOut().catch((e) => host.log.warn(`主动搭话检查失败: ${String(e)}`));
    }, Math.max(60_000, this.opts.cfg.tickMs));
    this.reachTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.reachTimer) clearInterval(this.reachTimer);
    this.timer = null;
    this.reachTimer = null;
    this.host = null;
    await this.pendingReach;
    this.flush();
  }

  // ── 主动性 ──────────────────────────────────────────────────────────────
  //
  // 真人不会只在被叫的时候才存在——会突然想起某个人，主动说句话。
  // 这里只负责「起个念」：推一条内部事件进总线，剩下的交给正常的对话流程。
  // 她也可以用 humanlike_life_reach 自己决定找谁。

  /**
   * 到点没到点。四种时机都要对：不在睡、闲了一阵、隔得够久、别在半夜。
   */
  private shouldReachOut(): boolean {
    const cfg = this.opts.cfg;
    if (!cfg.reachOut) return false;
    const s = this.state;
    if (/睡死|已睡|睡着了|入眠/.test(s.activity)) return false;
    if (s.energy < 0.2) return false;

    if (this.rhythm?.status().quietNow) return false

    const gap = cfg.reachFavored && this.favoredKey()
      ? Math.min(cfg.reachMinGapMinutes, cfg.reachFavoredGapMinutes) : cfg.reachMinGapMinutes;
    if (this.lastReachAt && Date.now() - this.lastReachAt < minutes(gap)) return false;

    return true;
  }

  private lastPrivateTurn(id: string): PrivateTurn | undefined {
    const turns = this.privateTurns.get(id);
    return turns?.size === 1 ? turns.values().next().value : undefined;
  }

  private canReach(id: string, now: number): boolean {
    // 同一个裸账号近期出现在两个平台时不猜收件人。不同渠道不能相互解除勿扰。
    const turns = this.privateTurns.get(id);
    return (!turns || turns.size === 1) && (this.lastPrivateTurn(id)?.pauseUntil ?? 0) <= now;
  }

  /** 首次读一个有界窗口，随后按游标增量读取。普通候选至少静默六小时，来源证据需保留得更久。 */
  private async refreshHeardAt(): Promise<boolean> {
    const now = Date.now();
    const favored = this.favoredKey();
    const host = this.host;
    if (host?.store?.range) {
      try {
        const from = now - minutes(Math.max(24 * 60, this.opts.cfg.reachFavoredGapMinutes));
        const latest = host.store.latestCursor?.();
        const bounded = Number.isSafeInteger(latest) && latest >= 0;
        const reset = this.heardCursor === undefined || !bounded || latest < this.heardCursor;
        const events = !reset && latest === this.heardCursor ? [] : await host.store.range({
          origin: 'external',
          ...(reset ? { fromTs: new Date(from).toISOString() } : { fromCursor: this.heardCursor! + 1 }),
          ...(bounded ? { toCursor: latest } : {}),
        });
        if (this.host !== host) return false;
        if (reset) this.privateTurns.clear();
        for (const [id, bySource] of this.privateTurns) {
          for (const [source, turn] of bySource) if (turn.at < from) bySource.delete(source);
          if (!bySource.size) this.privateTurns.delete(id);
        }
        for (const event of events) {
          const id = privateTurnId(event);
          if (!id) continue;
          const at = Date.parse(event.ts);
          if (!Number.isFinite(at) || at > now || at < from) continue;
          const source = event.source === 'qqbot' ? 'qq' : event.source;
          const bySource = this.privateTurns.get(id) ?? new Map<string, PrivateTurn>();
          if (at < (bySource.get(source)?.at ?? 0)) continue;
          bySource.set(source, { at, source, pauseUntil: at + pauseMs(chatText(event)) });
          this.privateTurns.set(id, bySource);
        }
        this.heardCursor = bounded ? latest : undefined;
      } catch (error) {
        host.log.warn(`主动搭话的消息时间查询失败: ${String(error)}`);
        return false;
      }
    }
    // 真实私聊优先，避免群内互动写入的 lastAt 盖过真实私聊的收尾时间。
    this.lastFavoredHeardAt = this.lastPrivateTurn(favored)?.at ?? null;
    if (!this.lastFavoredHeardAt && favored && existsSync(this.affinityFile)) {
      try {
        const j = JSON.parse(readFileSync(this.affinityFile, 'utf8')) as { people?: Record<string, { lastAt?: string }> };
        const rec = j.people?.[favored] ?? j.people?.[`private:${favored}`];
        const at = rec?.lastAt ? Date.parse(rec.lastAt) : 0;
        if (at > 0 && at <= now) this.lastFavoredHeardAt = at;
      } catch { /* 账本暂不可读，不将它视为已确认的私聊来源。 */ }
    }
    return true;
  }

  /**
   * 挑一个想找的人。
   *
   * 那个人优先：她在意他，想找他的时候不该排在「其他熟人」后面。以前这里是先
   * 排除那个人、只在没有别人可找时才退而求其次想他——那是「找别人聊天，顺手
   * 想起你」。现在先考虑他，隔得够久就去找他；只有他刚聊过、或者这个开关
   * 关着的时候，才轮到别人。
   */
  /**
   * 那个人的账号串。`favoredId` 是 0 表示没设这个人，这里返回空串。
   *
   * 三处用到它（挑目标、挑中之后说话、读他的消息时间）都靠这个空串判断"没这个人"——
   * 少了这层，`0` 会被当成一个真账号，去给账号 0 发消息。
   */
  private favoredKey(): string {
    return privateId(this.opts.cfg.favoredId) ?? '';
  }

  private pickReachTarget(automatic = false): ReachTarget | null {
    try {
      const favored = this.favoredKey();
      const now = Date.now();
      const cfg = this.opts.cfg;

      // 先看那个人：他不需要交情门槛，隔够久就行。
      // 用「上次跟他说话」算，而不是「上次主动找他」——她刚回过他消息，
      // 却又被推到"好久没理他了"的念头，那种前后矛盾最出戏。
      if (cfg.reachFavored && favored !== '' && this.canReach(favored, now)) {
        const last = Math.max(this.lastFavoredHeardAt ?? 0, this.lastFavoredReachAt ?? 0,
          automatic ? this.lastFavoredReachAttemptAt ?? 0 : 0);
        const silentHours = this.lastFavoredHeardAt ? (now - this.lastFavoredHeardAt) / 3_600_000 : Number.POSITIVE_INFINITY;
        const longEnough = !last || now - last >= minutes(cfg.reachFavoredGapMinutes);
        if (longEnough) {
          if (automatic) {
            this.lastFavoredReachAttemptAt = now;
            this.markDirty();
            this.flush();
          }
          if (!automatic || (cfg.reachFavoredChance > 0 && Math.random() < cfg.reachFavoredChance)) {
            return { qq: favored, score: this.opts.cfg.favoredScore, silentHours, isFavored: true };
          }
        }
      }

      const lastAttempt = Math.max(this.lastReachAt ?? 0, this.lastReachAttemptAt ?? 0);
      if (automatic && lastAttempt && now - lastAttempt < minutes(cfg.reachMinGapMinutes)) return null;
      if (automatic) {
        this.lastReachAttemptAt = now;
        this.markDirty();
        this.flush();
      }
      if (!existsSync(this.affinityFile)) return null;
      const j = JSON.parse(readFileSync(this.affinityFile, 'utf8')) as {
        people?: Record<string, { score?: number; lastAt?: string; msgs?: number }>;
      };
      const cands: ReachTarget[] = [];
      for (const [rawId, rec] of Object.entries(j.people ?? {})) {
        const id = privateId(rawId);
        if (!id || id === favored || !this.canReach(id, now)) continue;
        const score = Number(rec?.score ?? 0);
        if (score < cfg.reachMinScore) continue;
        const last = this.lastPrivateTurn(id)?.at ?? (rec?.lastAt ? Date.parse(rec.lastAt) || 0 : 0);
        if (!last) continue;
        const silentHours = (now - last) / 3_600_000;
        if (silentHours < 6) continue;                 // 刚聊过就别去烦
        cands.push({ qq: id, score, silentHours, isFavored: false });
      }
      // 结合开口效用分、交情深度与静默时长做软加权排序（避免只看单一维度）
      const maxScore = Math.max(1, this.opts.affinityCfg?.maxScore ?? 100);
      const silences = this.rhythm?.status().silences ?? 0;
      const desireBoost = this.opts.desireProvider?.().boost ?? 0;
      const rankOf = (t: ReachTarget): number => {
        const u = computeUtility({
          source: 'contact',
          salience: Math.min(1, 0.35 + desireBoost + Math.min(t.silentHours, 72) / 120),
          closeness: Math.max(0.1, Math.min(1, t.score / maxScore)),
          minutesSinceUser: Math.round(t.silentHours * 60),
          unanswered: silences,
        });
        return (u.score + 1) * (t.score * Math.min(t.silentHours, 168));
      };
      cands.sort((a, b) => rankOf(b) - rankOf(a));
      const top = cands.slice(0, 3);
      if (!top.length) return null;
      const effectiveChance = cfg.reachChance <= 0 ? 0 : Math.min(1, cfg.reachChance + desireBoost);
      if (automatic && (effectiveChance <= 0 || Math.random() >= effectiveChance)) return null;
      return top[Math.floor(Math.random() * top.length)]!;
    } catch { return null; }
  }

  private relationship(target: ReachTarget): string {
    const cfg = this.opts.affinityCfg;
    const tier = tierOf(target.score, cfg?.tiers.length ? cfg.tiers : DEFAULT_TIERS);
    const say = cfg?.favoredId && String(cfg.favoredId) === target.qq ? cfg.favoredSay : tier.say;
    return `交情 ${Math.round(target.score)} 分，${tier.name}；态度：${say}`;
  }

  /** 到点了就推一条"我想找他说句话"的念头。 */
  maybeReachOut(): Promise<void> {
    if (this.reaching) return this.pendingReach;
    this.reaching = true;
    this.pendingReach = this.runReachOut().finally(() => { this.reaching = false; });
    return this.pendingReach;
  }

  private async runReachOut(): Promise<void> {
    const host = this.host;
    if (!host || !this.shouldReachOut()) return;
    if (!await this.refreshHeardAt() || this.host !== host || !this.shouldReachOut()) return;

    const target = this.pickReachTarget(true);
    if (!target) return;
    const gap = Number.isFinite(target.silentHours)
      ? `距记录中的上次交流 ${Math.round(target.silentHours * 60)} 分钟`
      : '未记录上次交流时间';
    // 只有确认过的 QQ 私聊能拿到该账号的定向口袋。未确认时仍可使用通用线索。
    const recipient = this.lastPrivateTurn(target.qq)?.source === 'qq' ? target.qq : undefined;
    const desire = this.opts.desireProvider?.(recipient) ?? { boost: 0, cue: '' };
    if (this.opts.cfg.utilityGate === true) {
      const util = computeUtility({
        source: desire.cue ? 'memory' : 'contact',
        salience: desire.cue ? 0.85 : 0.6,
        closeness: Math.min(1, Math.max(0, target.score / 100)),
        minutesSinceUser: Number.isFinite(target.silentHours) ? target.silentHours * 60 : null,
        othersTalking: this.opts.isOthersTalking?.() === true,
        unanswered: this.rhythm?.status().silences ?? 0,
      });
      if (!util.ok) return;
    }
    const text = `主动搭话检查选中 ${target.qq}：${this.relationship(target)}；${gap}。`
      + (desire.cue ? `\n当前表达动机：${desire.cue}（顺口可以聊这个，不想提就随你）。` : '')
      + (desire.pocketId ? `只在确实聊到后用 humanlike_agency(action="shared", id="${desire.pocketId}") 划掉。` : '')
      + `真有想说的再${this.reachSendHint(target.qq)}。没合适的话就安静跳过，不编造做过的事。`;
    const reservation = this.rhythm?.reserve({ naturalShare: this.rhythm.naturalShareAllowed(), channel: target.qq, expectReply: !recipient })
    if (reservation && !reservation.allowed) return

    const prevLastReachAt = this.lastReachAt;
    const prevLastFavoredReachAt = this.lastFavoredReachAt;
    const reachedAt = Date.now();
    this.lastReachAt = reachedAt;
    if (target.isFavored) this.lastFavoredReachAt = reachedAt;
    this.markDirty();
    this.flush();
    try {
      await host.pushEvent({
        type: 'life.reach',
        ts: nowIso(this.opts.timezone),
        source: this.id,
        origin: 'internal',
        senderKey: target.qq,
        text,
        meta: { targetAccount: target.qq, score: target.score, ...(recipient ? { targetQQ: recipient, qqRecipient: recipient } : {}), ...(desire.pocketId ? { pocketId: desire.pocketId } : {}) },
      }, { trigger: 'flush' });
      reservation?.commit()
      this.opts.onReachOut?.({ target: target.qq, isFavored: target.isFavored })
    } catch (err) {
      reservation?.cancel()
      this.lastReachAt = prevLastReachAt;
      if (target.isFavored) this.lastFavoredReachAt = prevLastFavoredReachAt;
      this.markDirty();
      this.flush();
      throw err;
    }
  }

  // ── 工具 ────────────────────────────────────────────────────────────────

  private snapshotText(): string {
    const s = this.tick();
    const mood = this.opts.moodOverride?.() || s.mood;
    const pct = Math.round(s.energy * 100);
    const feel = s.energy < ENERGY_LOW ? '很累' : s.energy > ENERGY_HIGH ? '精神不错' : '一般';
    const lines = [
      `模拟生活状态（不代表现实执行）：${s.activity}`,
      `心情：${mood}`,
      `精力：${pct}%（${feel}）`,
    ];
    if (s.events.length) {
      lines.push('今天：');
      for (const e of s.events) lines.push(`  · ${e.text}${e.from ? '（接上一件）' : ''}`);
    } else {
      lines.push('今天：还没什么特别的事');
    }
    return lines.join('\n');
  }

  private nowTool(): ToolDef {
    return {
      name: 'humanlike_life_now',
      description: '看看自己现在是什么状态：在干嘛、心情、精力、今天遇到的事。想不起来自己在做什么的时候用。',
      tags: ['read'],
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      handler: async () => this.snapshotText(),
    };
  }

  private setTool(): ToolDef {
    return {
      name: 'humanlike_life_set',
      description:
        '改自己「正在做的事」。你刚去睡了、出门了、开始干别的了，就用它记一下，'
        + '这样下次别人问起时你答得上。只写一句话，别写成日记。',
      tags: ['write'],
      parameters: {
        type: 'object', additionalProperties: false,
        properties: { activity: { type: 'string', description: '一句话，例如「在煮东西，快好了」。' } },
        required: ['activity'],
      },
      handler: async (args) => {
        const a = String(args.activity ?? '').trim();
        if (!a) return '[bad input] activity 不能为空';
        const s = this.state;
        s.activity = a.slice(0, 60);
        s.activityUntil = Date.now() + minutes(this.randInterval('activity'));
        this.markDirty();
        return `好，你现在：${s.activity}`;
      },
    };
  }

  private addEventTool(): ToolDef {
    return {
      name: 'humanlike_life_event',
      description:
        '记一件今天发生的小事。日常的、具体的、有点小情绪的都可以，但别戏剧化。'
        + '记下来的会被你想起来，成为搭话的素材。',
      tags: ['write'],
      parameters: {
        type: 'object', additionalProperties: false,
        properties: { text: { type: 'string', description: '一句话，例如「今天做菜失手了」。' } },
        required: ['text'],
      },
      handler: async (args) => {
        const t = String(args.text ?? '').trim();
        if (!t) return '[bad input] text 不能为空';
        const ok = this.addEvent(t.slice(0, 80));
        return ok ? `已存进今天的小事里：${t.slice(0, 80)}` : '这件已经存过了。';
      },
    };
  }

  private tickTool(): ToolDef {
    return {
      name: 'humanlike_life_tick',
      description: '让时间往前走一下。想换个状态、或者觉得「这会儿该干点别的了」的时候用。',
      tags: ['write'],
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      handler: async () => {
        this.state.activityUntil = 0;
        this.state.moodUntil = 0;
        const s = this.tick();
        return `换好了。\n这会儿：${s.activity}\n心情：${s.mood}`;
      },
    };
  }
}

const LIFE_UTILITY_DECL: Omit<ToolDef, 'handler'> = {
  name: 'humanlike_life_utility',
  description:
    '算一下「现在值不值得主动开口」：由头值 − 打扰成本。只给你一个解释，'
    + '不会真的发消息、也不会改变任何状态。想不通为什么没找人、或拿不准该不该开口时用。',
  tags: ['read'],
  parameters: {
    type: 'object', additionalProperties: false,
    properties: {
      source: { type: 'string', description: '由头从哪来，如 thread（惦记的事）、memory（想起的事）、contact（想找的人）、social（群聊）、body（状态）、agenda（日程）。' },
      salience: { type: 'number', description: '这条由头本身有多显著（0~1）。不填按 0.5 算。' },
      minutesSinceUser: { type: 'number', description: '距对方上次说话多少分钟。不填用记录里的最近一次。' },
      busy: { type: 'boolean', description: '对方现在忙吗？忙只加打扰成本，不硬性拦住。' },
      unanswered: { type: 'integer', description: '连续几次主动没被回应。2 次及以上会拦住。' },
    },
  },
};

/** 全部工具的声明;自描述要列出 tools() 能返回的每一个。 */
export const LIFE_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  {
    name: 'humanlike_life_reach',
    description:
      '忽然想找某个人说句话。想不起该找谁时用它，它会按交情和"多久没聊"给你一个对象。'
      + '真有具体的事才联系，没话想说就跳过，别编造经历。',
    tags: ['read'],
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'humanlike_life_now',
    description: '看看自己现在是什么状态：在干嘛、心情、精力、今天遇到的事。想不起来自己在做什么的时候用。',
    tags: ['read'],
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'humanlike_life_set',
    description:
      '改自己「正在做的事」。你刚去睡了、出门了、开始干别的了，就用它记一下，'
      + '这样下次别人问起时你答得上。只写一句话，别写成日记。',
    tags: ['write'],
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { activity: { type: 'string', description: '一句话，例如「在煮东西，快好了」。' } },
      required: ['activity'],
    },
  },
  {
    name: 'humanlike_life_event',
    description:
      '记一件今天发生的小事。日常的、具体的、有点小情绪的都可以，但别戏剧化。'
      + '记下来的会被你想起来，成为搭话的素材。',
    tags: ['write'],
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { text: { type: 'string', description: '一句话，例如「今天做菜失手了」。' } },
      required: ['text'],
    },
  },
  {
    name: 'humanlike_life_tick',
    description: '让时间往前走一下。想换个状态、或者觉得「这会儿该干点别的了」的时候用。',
    tags: ['write'],
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
  LIFE_UTILITY_DECL,
];
