/**
 * 好感度 World。
 *
 * 普通互动从事件库按游标去重计数；有具体缘由的涨跌由模型通过 adjust 记录。
 *
 * 分数、档位与情绪余波都落盘在 `<dataDir>/affinity.json`。
 */
import { createHash } from 'node:crypto';
import { qqMessages, type QQMessage } from '../../qq-messages.ts';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EventEnvelope, ToolDef, World, WorldWebUiDecl, WorldHost } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts'
import { nowIso, parseTimeIn } from 'cortico/core/util.ts';
import { readJsonSafe, writeJsonAtomic } from '../../store-util.ts';
import { AFFINITY_CONFIG_GROUP, DEFAULT_TIERS, type AffinityConfigSection, type AffinityTier } from './config.ts';

/** 环境提示词模板。role=envPrompt 的声明缺了就不进系统前缀，所以必须在 console() 里报出来。 */
const ENV_PROMPT_FILE = fileURLToPath(new URL('../../ENV_PROMPT.md', import.meta.url));

/** 一个人的好感度记录。 */
export interface AffinityRecord {
  /** 0~100 */
  score: number;
  /** 累计互动句数 */
  msgs: number;
  /** 历史最高分——用来实现朋友保底 */
  best: number;
  firstAt: string;
  lastAt: string;
  /** 最后一次涨跌的原因，方便她回溯 */
  note: string;
  /** 上次涨分算在哪一天（每日上限用） */
  day?: string;
  /** 那天已经涨了多少 */
  gainedToday?: number;
  /** 群友印象/小圈子标签（如：爱钓鱼、打瓦搭子、夜猫子），最多 6 个 */
  tags?: string[];
  /** 平时怎么称呼对方（如：哥、老张、小陈），最多 12 字 */
  callAs?: string;
  /** 对方的雷点或别提的事（如：讨厌香菜、别催早睡），最多 24 字 */
  avoid?: string;
  /** 已核对的 QQ 消息游标；旧版本的查询次数另存，不冒充真实句数。 */
  messageCursor?: number;
  legacyQueryCount?: number;
  /** 已按发言人补过旧版漏掉的当日群聊。 */
  qqParticipants?: true;
  /** 有平台消息号时，为最近 64 条保存去重摘要。 */
  recentQQ?: string[];
  /**
   * 情绪余波。好感度是长期关系分，这个是「刚才那事我还没过去」——
   * 吵完架不会立刻恢复，被夸了也会高兴一阵子。新的在前，最多留 3 条。
   */
  emotions?: Emotion[];
}

/** 一次情绪的残留。强度随时间指数衰减。 */
export interface Emotion {
  kind: 'upset' | 'happy';
  /** 0~1，记录时的强度就是 |delta|/3 */
  intensity: number;
  reason: string;
  /** 峰值时刻，ISO 字符串（和其余时间字段一致，便于人读） */
  peakAt: string;
  /** 半衰期，毫秒 */
  halfLifeMs: number;
}

export interface GroupVibe {
  /** 群名或频道备注，最多 24 字 */
  name?: string;
  /** 群画风/气氛（如：摸鱼游戏群、爱反串、正经技术群），最多 40 字 */
  vibe?: string;
  /** 常玩梗、活跃规律或雷区，最多 60 字 */
  notes?: string;
  /** 群内熟人角色标签（最多 8 人，如 { "云朵": "架构大佬" }），仅对应群聊按需加载 */
  roles?: Record<string, string>;
  /** 群内当下短期气氛/情绪备注（最多 20 字，45 分钟 TTL 自动过期） */
  mood?: string;
  /** mood 写入时间（ISO 字符串） */
  moodAt?: string;
  updatedAt: string;
}

export interface AffinityFile {
  version: number;
  people: Record<string, AffinityRecord>;
  /** 跨平台群聊/频道氛围卡（按群号或频道 ID 索引） */
  groups?: Record<string, GroupVibe>;
}

/**
 * 关系档位。分数落在哪一档，就按哪一档的态度说话。
 *
 * 只是 `AffinityTier` 的别名——档位表现在是配置（`worlds.humanlike.affinity.tiers`），
 * 这个类型保留给按名字导入的老代码。
 */
export type Tier = AffinityTier;

export function tierOf(score: number, tiers: readonly Tier[] = DEFAULT_TIERS): Tier {
  const sorted = [...tiers].sort((a, b) => b.min - a.min);
  return sorted.find((t) => score >= t.min) ?? sorted[sorted.length - 1]!;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** 升到下一档还差多少；已到顶回 null。 */
function nextTier(score: number, tiers: readonly Tier[] = DEFAULT_TIERS): { tier: Tier; need: number } | null {
  const higher = [...tiers].sort((a, b) => a.min - b.min).find((t) => t.min > score);
  return higher ? { tier: higher, need: round1(higher.min - score) } : null;
}

const INTERNAL_SOURCES = new Set(['humanlike', 'clock', 'mind', 'life', 'together', 'affinity', 'learn', 'real', 'pulse', 'voice']);

/** qq 参数的兼容说明：四个工具声明共用，避免文案漂移。 */
const QQ_PARAM_DESC = '兼容旧参数：对方的 QQ 号（有 account 时可不填）。';

/** 通用跨平台账号标识归一化：支持 QQ 号、Discord/Telegram/微信/飞书/Console 等任意平台 ID。 */
export function normalizeAccountId(raw: unknown): string | null {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) return null;
    return String(raw);
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s || s === '0' || Object.hasOwn(Object.prototype, s) || s === 'prototype' || s.length > 128 || /[\r\n\0]/.test(s)) return null;
    if (/^-?\d+(\.\d+)?$/.test(s)) {
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) return null;
    }
    return s;
  }
  return null;
}

function personId(raw: unknown): string | null {
  const id = normalizeAccountId(raw);
  if (!id || /^(?:(?:qq|qqbot|qq-official)[.:])?(?:group|channel):/i.test(id)) return null;
  return id.replace(/^private:(?=[1-9]\d{0,21}$)/, '');
}

interface Interaction { at: number; ts: string; ref?: string; alreadyCounted?: boolean }

function participants(e: EventEnvelope): QQMessage[] {
  const messages = qqMessages(e);
  if (messages !== undefined) return messages;
  // 其他平台沿用原始账号键，不能把任意来源的 user 字段当作 QQ 群友。
  const id = personId(e.senderKey);
  if (!id || (e.meta?.user_id != null && String(e.meta.user_id) !== id)) return [];
  return [{ account: id, room: id, atMe: false }];
}

/** 判定外部事件是否为跨平台真实聊天消息（排除报时、回放、识图、撤回等派生材料）。 */
export function isInboundChatMessage(event: { contextDelivery?: unknown; ephemeral?: unknown; source?: string; type?: string; origin?: string; meta?: Record<string, unknown> }): boolean {
  if (event.origin !== 'external' || event.ephemeral === true || event.contextDelivery === 'archive-only') return false;
  if (event.meta?.direction === 'outbound' || event.meta?.self === true) return false;
  if (event.meta?.materialKind || event.meta?.sourceEvent) return false;
  if (event.type === 'qq.message' && event.meta?.batchCount === 0) return false;
  if (event.source && INTERNAL_SOURCES.has(event.source)) return false;
  const t = String(event.type ?? '');
  return t === 'message' || t === 'console.input' || t.endsWith('.message');
}

/** 计算久别重逢断联体感：不足 24 小时返回 null（零额外输出）。 */
export function formatSilenceGap(lastAtIso: string | undefined, now = Date.now()): string | null {
  if (!lastAtIso) return null;
  const at = Date.parse(lastAtIso);
  if (!Number.isFinite(at) || at > now) return null;
  const hours = (now - at) / 3_600_000;
  if (hours < 24) return null;
  if (hours < 48) return '快一天没说上话了';
  if (hours < 96) return '有两三天没聊过了';
  if (hours < 168) return '快一周没冒头了';
  return '好久没见着人影了（超过一周没聊）';
}

export class AffinityWorld implements World {
  readonly id = 'affinity';
  private data: AffinityFile = { version: 1, people: {} };
  private host: WorldHost | null = null;
  private dirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly file: string;
  private syncTail: Promise<void> = Promise.resolve();
  private waiting?: { people: Map<string, AffinityRecord>; done: Promise<void> };
  private readonly recentReads = new Map<string, { at: number; text: string }>();
  private readonly lastWeightAt = new Map<string, number>();
  private lastFavoredSyncAt = 0;
  private favoredCursor?: number;

  constructor(
    private readonly opts: {
      cfg: AffinityConfigSection;
      dataDir: string;
      timezone: string;
      onMoodImpact?: (delta: number, reason: string, isFavored: boolean) => void;
      /** 外部情绪权重：按她此刻的心情放大/收敛模型主动调的加减分（只影响工具这条路）。 */
      scoreWeight?: (delta: number) => number | Promise<number>;
      /** 面板手动记下一条情绪余波时通知外部（内在情绪据此拨轴）。 */
      onEmotionAdded?: (input: { account: string; kind: 'happy' | 'upset'; intensity: number; favored: boolean }) => void;
    },
  ) {
    this.file = join(opts.dataDir, 'affinity.json');
    this.load();
  }

  // ── 持久化 ──────────────────────────────────────────────────────────────

  /** 取消待执行的防抖写盘，避免外部恢复文件时被旧内存覆盖。 */
  cancelPendingSave(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.dirty = false;
  }

  /** 立即落盘待写入的数据（备份/导入前调用，避免丢失 <=300ms 的缓冲改动）。 */
  flushPending(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.flush();
  }

  /** 取消待写定时器并从磁盘重新加载数据到内存。 */
  reload(): void {
    this.cancelPendingSave();
    this.recentReads.clear();
    this.load();
  }

  private load(): void {
    this.waiting = undefined;
    this.favoredCursor = undefined;
    this.lastFavoredSyncAt = 0;
    const raw = readJsonSafe<unknown>(this.file, () => null, 'affinity.json');
    if (raw && typeof raw === 'object') {
      const parsed = raw as Partial<AffinityFile>;
      if (parsed.people && typeof parsed.people === 'object' && !Array.isArray(parsed.people)) {
        this.data = {
          version: 1,
          people: parsed.people,
          ...(parsed.groups && typeof parsed.groups === 'object' && !Array.isArray(parsed.groups) ? { groups: parsed.groups } : {}),
        };
        return;
      }
    }
    this.data = { version: 1, people: {} };
  }

  /** 攒 300ms 再落盘：一次对话里可能连着调几次工具。 */
  private save(): void {
    this.dirty = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => this.flush(), 300);
    this.flushTimer.unref?.();
  }

  private flush(): void {
    this.flushTimer = null;
    if (!this.dirty) return;
    this.dirty = false;
    try {
      writeJsonAtomic(this.file, this.data, 1);
    } catch (e) {
      this.host?.log.error(`好感度落盘失败: ${String(e)}`);
    }
  }

  /** 关系档位表：配置里给了就用配置的，没给用默认。 */
  private tiers(): readonly AffinityTier[] {
    const t = this.opts.cfg.tiers;
    return Array.isArray(t) && t.length > 0 ? t : DEFAULT_TIERS;
  }

  /** 工具参数描述里提示一下那个人是谁；没设就什么都不说。 */
  private favoredHint(): string {
    const id = normalizeAccountId(this.opts.cfg.favoredId);
    return id === null ? '' : `分数固定的那个人是 ${id}。`;
  }

  // ── 读写一个人的记录 ────────────────────────────────────────────────────

  private isFavored(id: string): boolean {
    const fav = normalizeAccountId(this.opts.cfg.favoredId);
    return fav !== null && id === fav;
  }

  /** 那个人分数固定，不涨不跌。 */
  private scoreOf(id: string, rec: AffinityRecord): number {
    return this.isFavored(id) ? this.opts.cfg.favoredScore : rec.score;
  }

  private ensure(id: string): AffinityRecord {
    let rec = this.data.people[id];
    if (!rec) {
      const start = this.isFavored(id) ? this.opts.cfg.favoredScore : this.opts.cfg.startScore;
      rec = { score: start, msgs: 0, best: start, firstAt: '', lastAt: '', note: '' };
      this.data.people[id] = rec;
    }
    return rec;
  }

  /**
   * 按分数算出"该用什么态度"那段文本。档位、下一档差多少都写清楚，
   * 免得她自己猜。
   */
  private describe(id: string, rec: AffinityRecord): string {
    const gap = formatSilenceGap(rec.lastAt);
    if (this.isFavored(id)) {
      const extra: string[] = [];
      if (rec.callAs) extra.push(`平时称呼：${rec.callAs}`);
      if (rec.tags?.length) extra.push(`印象标签：${rec.tags.join('、')}`);
      if (rec.avoid) extra.push(`别踩的雷：${rec.avoid}`);
      return [
        `账号 ${id}：分数固定 ${this.opts.cfg.favoredScore}，不进涨跌。`,
        `态度：${this.opts.cfg.favoredSay}`,
        ...(extra.length ? [`小默契：${extra.join('；')}。`] : []),
        ...(gap ? [`断联体感：你们${gap}（接话时可以自然带点久别重逢的念叨或小吐槽）。`] : []),
        `这个是固定的，不会掉，也不需要理由。`,
      ].join('\n');
    }
    const score = this.scoreOf(id, rec);
    const t = tierOf(score, this.tiers());
    const lines = [
      `账号 ${id}：好感 ${round1(score)} / 100，档位「${t.name}」，聊过 ${rec.msgs} 句。`,
      `态度：${t.say}`,
    ];
    if (rec.callAs) lines.push(`平时称呼：${rec.callAs}。`);
    if (rec.tags?.length) lines.push(`印象标签：${rec.tags.join('、')}。`);
    if (rec.avoid) lines.push(`别踩的雷：${rec.avoid}。`);
    if (gap) lines.push(`断联体感：你们${gap}（接话时可自然带点久别重逢感，别像三分钟前刚聊过）。`);
    const up = nextTier(score, this.tiers());
    if (up) lines.push(`再涨 ${up.need} 分进「${up.tier.name}」档。`);
    if (rec.best >= this.opts.cfg.friendFloor) {
      lines.push(`他做过朋友，所以掉不破 ${this.opts.cfg.friendFloor} 分。`);
    }
    if (rec.note) lines.push(`上次变动：${rec.note}`);

    // 对这个人的情绪还没过去的话，一并报出来——不然她可能嘴上说"没事"但心里其实有气
    const live = this.liveEmotions(rec);
    if (live.length) {
      const e = live[0]!;
      const mins = Math.max(0, Math.round((Date.now() - Date.parse(e.e.peakAt)) / 60_000));
      const feel = e.e.kind === 'upset' ? '还有点气' : '还挺高兴';
      const fresh = mins < 60 ? `${mins} 分钟前` : `${Math.round(mins / 60)} 小时前`;
      lines.push(`情绪：${fresh}${e.e.reason ? `因为「${e.e.reason}」` : ''}，你现在${feel}（${round1(e.now * 100)}%）`);
    }
    return lines.join('\n');
  }

  /** 仅跟随真实来信更新已建档的成员。未建档的旁观者不会被加入人物表。 */
  observePeople(accounts: Iterable<string>): void {
    for (const id of new Set(accounts)) {
      if (!Object.hasOwn(this.data.people, id)) continue;
      void this.syncMessages(id, this.data.people[id]!).catch(() => {
        this.host?.log?.warn?.('人味：未能核对新聊天，下次有来信或查询这个人时重试。');
      });
    }
  }

  /** 面板只同步已建档的人，群里其他成员不会被批量建档。 */
  async syncPerson(account: string): Promise<string> {
    const id = personId(account);
    if (!id || !Object.hasOwn(this.data.people, id)) throw new Error('请先为这个人建档，使用个人账号。');
    if (!this.host?.store?.range) throw new Error('还未连接聊天记录。');
    const rec = this.data.people[id]!;
    await this.syncMessages(id, rec);
    if (!this.host || this.data.people[id] !== rec) throw new Error('档案已变化，请刷新后重试。');
    return `账号 ${id} 已核对，累计 ${rec.msgs} 句，好感 ${this.scoreOf(id, rec)} 分。`;
  }

  /** 同一批发言人共用一次记录读取。读途中到达的新请求排入下一批。 */
  private syncMessages(id: string, rec: AffinityRecord): Promise<void> {
    if (!this.waiting) {
      const people = new Map<string, AffinityRecord>();
      const done = this.syncTail.then(() => {
        if (this.waiting?.people === people) this.waiting = undefined;
        return this.syncPeople(people);
      });
      this.waiting = { people, done };
      this.syncTail = done.catch(() => {});
    }
    this.waiting.people.set(id, rec);
    return this.waiting.done;
  }

  private async syncPeople(people: Map<string, AffinityRecord>): Promise<void> {
    const host = this.host;
    if (!host?.store?.range) return;
    const through = await host.store.latestCursor();
    if (!Number.isSafeInteger(through) || through < 0) throw new Error('聊天记录游标无效。');
    const today = nowIso(this.opts.timezone).slice(0, 10);
    const midnight = parseTimeIn(this.opts.timezone, today + 'T00:00:00');
    let firstNew = through + 1;
    let includeToday = false;
    const rows = new Map<string, Interaction[]>();
    for (const [id, rec] of people) {
      if (this.data.people[id] !== rec || (rec.messageCursor === through && rec.qqParticipants)) continue;
      rows.set(id, []);
      if (rec.messageCursor === undefined || !rec.qqParticipants) includeToday = true;
      if (rec.messageCursor !== undefined) firstNew = Math.min(firstNew, rec.messageCursor + 1);
    }
    if (!rows.size) return;

    // 从最早的未读游标开始查增量。升级或初查所需的今天早些时候另查一次，两个区间不重叠。
    let cursor = 0;
    const collect = (events: EventEnvelope[], min: number, max: number) => {
      for (const event of [...events].sort((a, b) => a.cursor - b.cursor)) {
        if (!Number.isSafeInteger(event.cursor) || event.cursor < min || event.cursor > max || event.cursor <= cursor) continue;
        cursor = event.cursor;
        if (!isInboundChatMessage(event)) continue;
        const at = Date.parse(event.ts);
        if (!Number.isFinite(at) || at > Date.now()) continue;
        for (const line of participants(event)) {
          const id = line.account;
          const bucket = rows.get(id);
          if (!bucket) continue;
          const rec = people.get(id)!;
          const ref = line.messageId ? event.source + '/' + line.room + '/' + line.messageId : undefined;
          if (rec.messageCursor === undefined) {
            if (at < midnight) continue;
          } else if (cursor <= rec.messageCursor) {
            if (rec.qqParticipants || at < midnight) continue;
            if (event.senderKey === id || event.senderKey === 'private:' + id) {
              // 旧版已经计过的私聊和裸账号只补去重标记，防止升级后网络重投。
              if (ref) bucket.push({ ts: event.ts, at, ref, alreadyCounted: true });
              continue;
            }
          }
          bucket.push({ ts: event.ts, at, ref });
        }
      }
    };
    if (includeToday && firstNew > 1) {
      const fromTs = new Date(midnight).toISOString();
      collect(await host.store.range({ origin: 'external', fromTs, toCursor: firstNew - 1 }), 1, firstNew - 1);
    }
    if (firstNew <= through) {
      collect(await host.store.range({ origin: 'external', fromCursor: firstNew, toCursor: through }), firstNew, through);
    }
    // 任一读取失败均不推进游标，也不覆盖读途中删除或恢复的档案。
    if (this.host !== host) return;
    for (const [id, items] of rows) {
      const rec = people.get(id)!;
      if (this.data.people[id] !== rec) continue;
      this.credit(id, rec, items, today, midnight);
      rec.qqParticipants = true;
      rec.messageCursor = through;
    }
    this.save();
  }

  /** 累计互动，普通互动和主动调整共用当日上限。 */
  private credit(id: string, rec: AffinityRecord, rows: Interaction[], today: string, midnight: number): void {
    if (rec.messageCursor === undefined) { rec.legacyQueryCount = rec.msgs; rec.msgs = 0; }
    const recent = new Set(Array.isArray(rec.recentQQ) ? rec.recentQQ.slice(-64) : []);
    const favored = this.isFavored(id);
    for (const row of rows) {
      if (row.ref) {
        const digest = createHash('sha256').update(row.ref).digest('base64url').slice(0, 16);
        if (recent.has(digest)) continue;
        recent.add(digest);
      }
      if (row.alreadyCounted) continue;
      rec.msgs++;
      if (!Number.isFinite(Date.parse(rec.firstAt)) || row.at < Date.parse(rec.firstAt)) rec.firstAt = row.ts;
      if (!Number.isFinite(Date.parse(rec.lastAt)) || row.at > Date.parse(rec.lastAt)) rec.lastAt = row.ts;
      if (row.at < midnight || favored) continue;
      if (rec.day !== today) { rec.day = today; rec.gainedToday = 0; }
      const gain = Math.max(0, Math.min(this.opts.cfg.gainPerMessage, this.opts.cfg.dailyGainCap - (rec.gainedToday ?? 0), this.opts.cfg.maxScore - rec.score));
      const before = rec.score;
      rec.score = round1(rec.score + gain);
      rec.gainedToday = round1((rec.gainedToday ?? 0) + rec.score - before);
      rec.best = Math.max(rec.best, rec.score);
    }
    if (recent.size) rec.recentQQ = [...recent].slice(-64);
  }

  // ── 情绪余波 ────────────────────────────────────────────────────────────
  //
  // 好感度是长期的关系分，余波是「刚才那事我还没过去」。
  // 真人吵完架不会立刻恢复，被夸了也会高兴一阵子——这一层让语气有惯性。

  /** 当下还剩多少强度。指数衰减，半衰期到了减半。 */
  private decayedIntensity(e: Emotion): number {
    const elapsed = Date.now() - Date.parse(e.peakAt);
    if (!Number.isFinite(elapsed) || elapsed <= 0) return e.intensity;
    return e.intensity * Math.pow(0.5, elapsed / e.halfLifeMs);
  }

  /** 这个人的情绪余波里还没淡掉的那些（强度已按当下算过）。 */
  private liveEmotions(rec: AffinityRecord): Array<{ e: Emotion; now: number; index: number }> {
    const floor = this.opts.cfg.emotionFloor;
    return (rec.emotions ?? [])
      .map((e, index) => ({ e, now: this.decayedIntensity(e), index }))
      .filter((x) => x.now >= floor);
  }

  /**
   * 记一次情绪。强度取 |delta| / 3 —— 所以骂一句（-1.5）留半劲，
   * 说她胖（-3）留满劲。只留最近三条，免得旧情绪一直挂着。
   */
  private recordEmotion(rec: AffinityRecord, delta: number, reason: string): void {
    const intensity = Math.min(1, Math.max(0.3, Math.abs(delta) / 3));
    const e: Emotion = {
      kind: delta < 0 ? 'upset' : 'happy',
      intensity: round1(intensity),
      reason: reason || '（没记原因）',
      peakAt: nowIso(this.opts.timezone),
      halfLifeMs: this.opts.cfg.emotionHalfLifeMinutes * 60_000,
    };
    rec.emotions = [e, ...(rec.emotions ?? [])].slice(0, 3);
  }

  /** 情绪余波写进系统前缀的那一段；没有就返回空串。 */
  private emotionBlock(): string {
    const rows: Array<{ label: string; upset: boolean; strength: number; minutes: number }> = [];
    for (const [rawId, rec] of Object.entries(this.data.people)) {
      const id = normalizeAccountId(rawId);
      if (!id) continue;
      const label = rec.callAs ? `「${rec.callAs}」` : '一位熟人';
      for (const { e, now } of this.liveEmotions(rec)) {
        rows.push({ label, upset: e.kind === 'upset', strength: now, minutes: Math.max(0, Math.round((Date.now() - Date.parse(e.peakAt)) / 60_000)) });
      }
    }
    if (!rows.length) return '';
    rows.sort((a, b) => b.strength - a.strength);
    const lines = ['近期人际情绪余温（只当语气暗线，不照念）：'];
    for (const row of rows.slice(0, this.opts.cfg.emotionInPrompt)) {
      const deg = row.strength >= 0.7 ? '很' : row.strength >= 0.4 ? '挺' : '有点';
      const feel = row.upset ? `${deg}不愉快，还没完全消气` : `${deg}开心，余温还在`;
      const when = row.minutes < 30 ? '刚不久' : row.minutes < 180 ? '前一阵' : '早些时候';
      lines.push(`- ${when}跟${row.label}${feel}。`);
    }
    return lines.join('\n');
  }

  // ── World 契约 ──────────────────────────────────────────────────────────

  envPromptVars(): Record<string, string> {
    const favored = normalizeAccountId(this.opts.cfg.favoredId);
    let favoredProfile = '';
    if (favored !== null) {
      const rec = this.data.people[favored];
      if (rec) {
        const rules: string[] = [];
        if (rec.callAs) rules.push(`平时叫他「${rec.callAs}」`);
        if (rec.avoid) rules.push(`要注意避开的话题：${rec.avoid}`);
        if (rules.length) favoredProfile += `  称呼与习惯：${rules.join('；')}。\n`;
        if (rec.tags?.length) favoredProfile += `  背景印象（仅供参考，没聊到不必刻意提起）：${rec.tags.join('、')}。\n`;
        const gap = formatSilenceGap(rec.lastAt);
        if (gap) favoredProfile += `  久别重逢：你们${gap}，他突然来找你时可以自然带点想念或关心。\n`;
      }
    }
    return {
      'affinity.favoredLine': favored === null
        ? ''
        : `- 特别亲近的是 ${favored}。\n`
          + `  相处方式：${this.opts.cfg.favoredSay}\n`
          + favoredProfile
          + '  其他人则按各自的好感分自然相处。\n',
      'affinity.count': String(Object.keys(this.data.people).length),
      'affinity.emotions': this.emotionBlock(),
    };
  }

  tools(): ToolDef[] {
    return [this.getTool(), this.adjustTool(), this.listTool(), this.groupVibeTool()];
  }

  webUi(_language: Language = 'zh'): WorldWebUiDecl {
    const peopleCount = Object.keys(this.data.people).length;
    const groupCount = Object.keys(this.data.groups ?? {}).length;
    const fav = normalizeAccountId(this.opts.cfg.favoredId);
    const favCallAs = fav ? this.data.people[fav]?.callAs : undefined;
    return {
      lamps: [
        {
          label: '交情账',
          state: 'online',
          hint: `${peopleCount} 人${groupCount ? ` · ${groupCount} 群` : ''}${favCallAs ? ` · 称呼「${favCallAs}」` : ''}`,
        },
      ],
      badges: [
        { label: '记人', value: `${peopleCount} 人`, tone: 'plain' },
        ...(groupCount > 0 ? [{ label: '群氛围', value: `${groupCount} 群`, tone: 'plain' as const }] : []),
      ],
      config: [AFFINITY_CONFIG_GROUP],
      promptDocs: [
        {
          key: 'worlds.affinity.envPrompt',
          title: '好感度 · 环境提示词',
          description: '告诉她回话前先查交情、什么时候该记一笔。这段进系统前缀。',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [
            { name: 'affinity.favoredLine', description: '那个分数固定的人怎么对待；没设就是一句「没有」。' },
            { name: 'affinity.count', description: '心里记着多少个人的交情。' },
            { name: 'affinity.emotions', description: '还没过去的那些事，会影响此刻的调子。' },
          ],
        },
      ],
    };
  }

  /** 供 WebUI 养成台读取的结构化关系与群氛围快照。 */
  studioSnapshot(): {
    favoredId: string | null;
    people: Array<{
      id: string;
      score: number;
      tier: string;
      msgs: number;
      isFavored: boolean;
      callAs: string;
      tags: string[];
      avoid: string;
      gap: string | null;
      lastAt: string;
      emotions: Array<{ kind: 'happy' | 'upset'; intensity: number; reason: string; peakAt: string; index: number }>;
    }>;
    groups: Array<{ id: string; name: string; vibe: string; notes: string; updatedAt: string; roles: Record<string, string> }>;
  } {
    const favoredId = normalizeAccountId(this.opts.cfg.favoredId);
    const tiers = this.tiers();
    // 面板先检索再按 30 人分页，不能在检索前丢掉后面的低分档案。
    const people = Object.entries(this.data.people)
      .map(([id, rec]) => {
        const score = this.scoreOf(id, rec);
        return {
          id,
          score: round1(score),
          tier: this.isFavored(id) ? '固定' : tierOf(score, tiers).name,
          msgs: rec.msgs ?? 0,
          isFavored: this.isFavored(id),
          callAs: rec.callAs ?? '',
          tags: rec.tags ?? [],
          avoid: rec.avoid ?? '',
          gap: formatSilenceGap(rec.lastAt),
          lastAt: rec.lastAt ?? '',
          emotions: this.liveEmotions(rec).map(({ e, now: live, index }) => ({
            kind: e.kind,
            intensity: round1(live),
            reason: e.reason,
            peakAt: e.peakAt,
            index,
          })),
        };
      })
      .sort((a, b) => (b.isFavored ? 1 : 0) - (a.isFavored ? 1 : 0) || b.score - a.score);
    const groups = Object.entries(this.data.groups ?? {}).map(([id, g]) => ({
      id,
      name: g.name ?? '',
      vibe: g.vibe ?? '',
      notes: g.notes ?? '',
      updatedAt: g.updatedAt ?? '',
      roles: { ...(g.roles ?? {}) },
    }));
    return { favoredId, people, groups };
  }

  /** 供 WebUI 养成台直接更新某人的称呼/标签列表/雷点（不影响分数）。 */
  updateProfileDirect(input: { account: string; callAs?: string; tags?: string[]; avoid?: string }): string {
    const id = personId(input.account);
    if (!id) throw new Error('账号标识无效');
    const rec = this.ensure(id);
    if (typeof input.callAs === 'string') {
      const v = input.callAs.replace(/\s+/g, ' ').trim().slice(0, 12);
      if (v) rec.callAs = v; else delete rec.callAs;
    }
    if (Array.isArray(input.tags)) {
      const cleaned = [...new Set(input.tags.map((x) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, 12)).filter(Boolean))].slice(0, 6);
      if (cleaned.length) rec.tags = cleaned; else delete rec.tags;
    }
    if (typeof input.avoid === 'string') {
      const v = input.avoid.replace(/\s+/g, ' ').trim().slice(0, 24);
      if (v) rec.avoid = v; else delete rec.avoid;
    }
    this.recentReads.delete(id);
    this.save();
    return `已更新账号 ${id} 的印象档案`;
  }

  /** 供 WebUI 养成台快捷微调某人好感分（受上下限约束；固定分账号不变）。 */
  quickAdjustScore(account: string, delta: number): string {
    const id = personId(account);
    if (!id) throw new Error('账号标识无效');
    if (!Number.isFinite(delta) || delta === 0) throw new Error('分值变化无效');
    if (this.isFavored(id)) return `账号 ${id} 为固定分数（${this.opts.cfg.favoredScore}），无需调分`;
    const rec = this.ensure(id);
    const before = rec.score;
    const next = Math.min(this.opts.cfg.maxScore, Math.max(this.opts.cfg.minScore, round1(before + delta)));
    rec.score = next;
    rec.best = Math.max(rec.best, next);
    this.recentReads.delete(id);
    this.save();
    return `账号 ${id} 好感：${before} → ${next}`;
  }

  /** 直接设分（面板用）：固定分账号拒绝；会更新 best、note、lastAt。 */
  setScore(account: string, score: number, reason = ''): string {
    const id = personId(account);
    if (!id) throw new Error('账号标识无效');
    if (!Number.isFinite(score)) throw new Error('分值无效');
    if (this.isFavored(id)) return `账号 ${id} 为固定分数（${this.opts.cfg.favoredScore}），不能改分`;
    const rec = this.ensure(id);
    const before = rec.score;
    const next = Math.min(this.opts.cfg.maxScore, Math.max(this.opts.cfg.minScore, round1(score)));
    rec.score = next;
    rec.best = Math.max(rec.best, next);
    rec.lastAt = nowIso(this.opts.timezone);
    const cleanReason = String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (cleanReason) rec.note = cleanReason;
    this.recentReads.delete(id);
    this.save();
    return `账号 ${id} 好感：${before} → ${next}${cleanReason ? `（${cleanReason}）` : ''}`;
  }

  /** 手动记一条情绪余波（面板用）：1~5 档，和自动记的 |delta|/3 口径对齐。 */
  addEmotion(account: string, kind: 'happy' | 'upset', intensity: number, reason: string): string {
    const id = personId(account);
    if (!id) throw new Error('账号标识无效');
    if (kind !== 'happy' && kind !== 'upset') throw new Error('情绪类型无效');
    const level = Math.max(1, Math.min(5, Math.round(Number(intensity) || 3)));
    const rec = this.ensure(id);
    const e: Emotion = {
      kind,
      intensity: round1(Math.min(1, Math.max(0.3, level / 5))),
      reason: String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) || '（没记原因）',
      peakAt: nowIso(this.opts.timezone),
      halfLifeMs: this.opts.cfg.emotionHalfLifeMinutes * 60_000,
    };
    rec.emotions = [e, ...(rec.emotions ?? [])].slice(0, 3);
    this.recentReads.delete(id);
    this.save();
    try {
      this.opts.onEmotionAdded?.({ account: id, kind, intensity: level, favored: this.isFavored(id) });
    } catch {
      /* 联动失败不影响情绪余波本身 */
    }
    return `已给账号 ${id} 记下一条${kind === 'happy' ? '开心' : '不快'}（${level}/5）：${e.reason}`;
  }

  /** 删一条情绪余波（面板用；index 对应 studioSnapshot 里的顺序）。 */
  removeEmotion(account: string, index: number): string {
    const id = normalizeAccountId(account);
    if (!id) throw new Error('账号标识无效');
    const rec = this.data.people[id];
    if (!rec?.emotions?.[index]) return `账号 ${id} 没有第 ${index + 1} 条情绪余波。`;
    const [gone] = rec.emotions.splice(index, 1);
    if (!rec.emotions.length) delete rec.emotions;
    this.recentReads.delete(id);
    this.save();
    return `已删掉账号 ${id} 的情绪余波：${gone?.reason ?? ''}`;
  }

  clearEmotions(account: string): string {
    const id = normalizeAccountId(account);
    if (!id) throw new Error('账号标识无效');
    const rec = this.data.people[id];
    if (!rec?.emotions?.length) return `账号 ${id} 当前没有情绪余波。`;
    delete rec.emotions;
    this.recentReads.delete(id);
    this.save();
    return `已清空账号 ${id} 的情绪余波。`;
  }

  /** 删除人物档案（面板用）；固定分账号拒绝，避免把 favored 记录删掉。 */
  removePerson(account: string): string {
    const id = normalizeAccountId(account);
    if (!id) throw new Error('账号标识无效');
    if (this.isFavored(id)) return `账号 ${id} 是固定分账号，不能删除。`;
    if (!this.data.people[id]) return `没找到账号 ${id} 的档案。`;
    delete this.data.people[id];
    this.recentReads.delete(id);
    this.save();
    return `已删除账号 ${id} 的档案。`;
  }

  /** 删除群氛围卡（面板用）。 */
  removeGroup(groupId: string): string {
    const gid = String(groupId ?? '').trim();
    if (!gid) throw new Error('群号无效');
    if (!this.data.groups?.[gid]) return `没找到群 ${gid} 的氛围卡。`;
    delete this.data.groups![gid];
    this.save();
    return `已删除群 ${gid} 的氛围卡。`;
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.load();
    this.recentReads.clear();
    void this.syncFavoredLastAt();
  }

  onTurnEnded(): void {
    if (Date.now() - this.lastFavoredSyncAt > 3 * 60_000) {
      void this.syncFavoredLastAt();
    }
  }

  /** 保持 favoredId 的 lastAt 与事件库最新外部消息同步，防止因未调 get 工具导致久别体感误报。 */
  private async syncFavoredLastAt(): Promise<void> {
    const host = this.host;
    const fav = normalizeAccountId(this.opts.cfg.favoredId);
    if (!host?.store?.range || !fav) return;
    this.lastFavoredSyncAt = Date.now();
    try {
      const data = this.data;
      const through = host.store.latestCursor();
      if (!Number.isSafeInteger(through) || through < 0 || this.favoredCursor === through) return;
      const fromTs = new Date(Date.now() - 8 * 86_400_000).toISOString();
      const tail = this.favoredCursor !== undefined && this.favoredCursor < through
        ? { fromCursor: this.favoredCursor + 1 } : {};
      const events = await host.store.range({ origin: 'external', fromTs, ...tail, toCursor: through });
      if (this.host !== host || this.data !== data) return;
      let latest = 0;
      let latestIso = '';
      for (const ev of events) {
        if (!isInboundChatMessage(ev)) continue;
        if (!participants(ev).some(item => item.account === fav)) continue;
        const at = Date.parse(ev.ts);
        if (Number.isFinite(at) && at <= Date.now() && at > latest) {
          latest = at;
          latestIso = ev.ts;
        }
      }
      this.favoredCursor = through;
      if (!latestIso) return;
      const rec = this.ensure(fav);
      const cur = Date.parse(rec.lastAt);
      if (!Number.isFinite(cur) || latest > cur) {
        rec.lastAt = latestIso;
        this.save();
      }
    } catch { /* ignore */ }
  }

  async stop(): Promise<void> {
    this.host = null;
    this.waiting = undefined;
    await this.syncTail;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flush();
  }

  // ── 工具 ────────────────────────────────────────────────────────────────

  private num(v: unknown): number | null {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  private formatGroupHint(groupIdRaw: unknown): string {
    const gid = normalizeAccountId(groupIdRaw);
    if (!gid) return '';
    const g = this.data.groups?.[gid];
    if (!g) return '';
    const title = g.name ? `${g.name}(${gid})` : gid;
    return `\n所在群氛围（${title}）：${g.vibe || '未写画风'}${g.notes ? `；${g.notes}` : ''}。`;
  }

  private getTool(): ToolDef {
    return {
      name: 'humanlike_affinity_get',
      description:
        '查某个账号跟你的交情：多少分、什么档位、该用什么态度对他；若传了 groupId 还会顺带返回该群的氛围卡。'
        + '这段上下文里查过的人不用再查，分数变了以 adjust 的返回为准。同步新消息的普通互动加分，重复查询不加分。'
        + '支持任意平台账号标识（如 QQ 号、Discord/Telegram/微信/飞书 ID、console 等），一般显示在消息发送者括号或元数据里。',
      tags: ['write', 'snapshot'],
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          account: { type: 'string', description: `对方的账号标识（支持各平台 ID、QQ 号等）。${this.favoredHint()}` },
          qq: { type: 'integer', description: `${QQ_PARAM_DESC}${this.favoredHint()}` },
          groupId: { type: 'string', description: '可选：当前所在群号或频道 ID，填了会一并带上该群的氛围卡，省一次工具调用。' },
        },
      },
      handler: async (args) => {
        const id = personId(args.account ?? args.qq);
        if (id === null) return '[bad input] 请填对方个人账号（account 或正整数 qq），群号请填 groupId';
        const rec = this.ensure(id);
        await this.syncMessages(id, rec);
        const text = this.describe(id, rec);
        const groupHint = this.formatGroupHint(args.groupId);
        const recent = this.recentReads.get(id);
        if (recent && Date.now() - recent.at < 5 * 60_000 && recent.text === text) {
          const tier = tierOf(this.scoreOf(id, rec), this.tiers());
          return `账号 ${id}：刚查过，没有变化。${this.isFavored(id) ? `固定 ${this.opts.cfg.favoredScore} 分；态度：${this.opts.cfg.favoredSay}` : `${rec.score} 分，${tier.name}；态度：${tier.say}`}。${groupHint}`;
        }
        this.recentReads.set(id, { at: Date.now(), text });
        this.save();
        return text + groupHint;
      },
    };
  }

  private adjustTool(): ToolDef {
    const cfg = this.opts.cfg;
    return {
      name: 'humanlike_affinity_adjust',
      description:
        '记一笔交情的变化。他做了让你高兴或生气的事，就调一下他的分数，并写一句为什么。'
        + `普通搭话已由事件库自动记分，不要再手动加；每日加分上限 ${cfg.dailyGainCap}。参考：夸你／说好话 +${cfg.gainPraise}；`
        + `跟你分享他自己的事 +${cfg.gainShare}；骂你（笨／傻／滚）-${cfg.lossInsult}；`
        + `**${cfg.lossHarshNote} -${cfg.lossHarsh}**；命令式使唤 -${cfg.lossCommand}。`
        + '别为了讨好谁乱加分——你现在怎么记的，以后就怎么对他。',
      tags: ['write'],
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          account: { type: 'string', description: '对方的账号标识（支持各平台 ID、QQ 号等）。' },
          qq: { type: 'integer', description: QQ_PARAM_DESC },
          delta: { type: 'number', description: '变化量，正数涨、负数跌。一次不要超过 ±3；仅改印象标签时可填 0。' },
          reason: { type: 'string', description: '为什么变。一句话。他看不到，是给你自己以后看的。' },
          addTag: { type: 'string', description: '可选：给对方加一个简短印象/圈子标签（如：爱钓鱼、打瓦搭子、夜猫子，最多 12 字）。' },
          removeTag: { type: 'string', description: '可选：移除一个已有印象标签。' },
          callAs: { type: 'string', description: '可选：记住平时怎么称呼对方（如：哥、老王，最多 12 字；传空串可清除）。' },
          avoid: { type: 'string', description: '可选：记住对方的雷点或别提的事（如：讨厌香菜，最多 24 字；传空串可清除）。' },
        },
        required: ['delta'],
      },
      handler: async (args) => {
        const id = personId(args.account ?? args.qq);
        const delta = this.num(args.delta);
        const reason = String(args.reason ?? '').trim();
        const addTag = typeof args.addTag === 'string' ? args.addTag.replace(/\s+/g, ' ').trim().slice(0, 12) : '';
        const removeTag = typeof args.removeTag === 'string' ? args.removeTag.replace(/\s+/g, ' ').trim().slice(0, 12) : '';
        const hasCallAs = typeof args.callAs === 'string';
        const callAs = hasCallAs ? String(args.callAs).replace(/\s+/g, ' ').trim().slice(0, 12) : '';
        const hasAvoid = typeof args.avoid === 'string';
        const avoid = hasAvoid ? String(args.avoid).replace(/\s+/g, ' ').trim().slice(0, 24) : '';
        const hasProfileOp = !!(addTag || removeTag || hasCallAs || hasAvoid);
        if (id === null) return '[bad input] 请填对方个人账号（account 或正整数 qq），群号请填 groupId';
        if (delta === null || (delta === 0 && !hasProfileOp)) return '[bad input] delta 要是非零数字';
        if (Math.abs(delta) > 3) return '[bad input] 一次最多 ±3，要更多就分几次';
        if (this.isFavored(id) && delta !== 0) {
          return `这个人的分数固定在 ${cfg.favoredScore}，不进涨跌。`;
        }

        const rec = this.ensure(id);
        if (hasProfileOp) {
          if (addTag || removeTag) {
            const set = new Set(rec.tags ?? []);
            if (removeTag) set.delete(removeTag);
            if (addTag) {
              set.delete(addTag);
              set.add(addTag);
            }
            rec.tags = [...set].slice(-6);
          }
          if (hasCallAs) {
            if (callAs) rec.callAs = callAs;
            else delete rec.callAs;
          }
          if (hasAvoid) {
            if (avoid) rec.avoid = avoid;
            else delete rec.avoid;
          }
          if (delta === 0) {
            this.recentReads.delete(id);
            this.save();
            const parts: string[] = [];
            if (rec.callAs) parts.push(`称呼「${rec.callAs}」`);
            if (rec.tags?.length) parts.push(`标签：${rec.tags.join('、')}`);
            if (rec.avoid) parts.push(`雷点：${rec.avoid}`);
            return `已更新账号 ${id} 印象档案：${parts.length ? parts.join('；') : '（已清空）'}。`;
          }
        }
        await this.syncMessages(id, rec);
        const before = rec.score;
        // 她此刻的情绪会放大或收敛这次加减分；同账号 10 分钟内只取一次权重，防双向联动正反馈自激。
        let weight = 1;
        const nowWeightAt = Date.now();
        const prevWeightAt = this.lastWeightAt.get(id) ?? 0;
        if (delta !== 0 && this.opts.scoreWeight && nowWeightAt - prevWeightAt >= 10 * 60_000) {
          try {
            const raw = await this.opts.scoreWeight(delta);
            if (Number.isFinite(raw) && raw > 0) {
              weight = Math.max(0.5, Math.min(1.5, raw));
              this.lastWeightAt.set(id, nowWeightAt);
            }
          } catch {
            weight = 1;
          }
        }
        const effective = delta * weight;
        let next = before + effective;

        if (effective > 0) {
          // 每日加分上限
          const today = nowIso(this.opts.timezone).slice(0, 10);
          if (rec.day !== today) { rec.day = today; rec.gainedToday = 0; }
          const room = Math.max(0, cfg.dailyGainCap - (rec.gainedToday ?? 0));
          const applied = Math.min(effective, room);
          next = before + applied;
        }

        // 朋友保底：到过 friendFloor 就一直保底
        if (rec.best >= cfg.friendFloor && next < cfg.friendFloor) next = cfg.friendFloor;
        next = Math.min(cfg.maxScore, Math.max(cfg.minScore, next));

        rec.score = round1(next);
        rec.best = Math.max(rec.best, rec.score);
        const appliedDelta = round1(rec.score - before);
        if (appliedDelta > 0) rec.gainedToday = round1((rec.gainedToday ?? 0) + appliedDelta);
        if (appliedDelta !== 0) {
          if (reason) rec.note = `${appliedDelta > 0 ? '+' : ''}${appliedDelta} ${reason}`;
          this.recordEmotion(rec, appliedDelta, reason);
          if (Math.abs(appliedDelta) >= 1.2) {
            this.opts.onMoodImpact?.(appliedDelta, reason || (appliedDelta > 0 ? '被人哄开心了' : '有点闹心'), this.isFavored(id));
          }
        }
        this.recentReads.delete(id);
        this.save();

        if (appliedDelta === 0) return `${rec.score} → ${rec.score}\n分数未变：已达${delta > 0 ? '每日加分上限或分数上限' : '分数下限或朋友保底'}。`;

        const tiers = this.tiers();
        const from = tierOf(before, tiers).name;
        const to = tierOf(rec.score, tiers).name;
        const bumped = from !== to ? `（${from} → **${to}**）` : '';
        const feel = appliedDelta < 0 ? '你现在还有点气，别装作没事' : '你现在心情不错，这股劲会持续一阵';
        return `${round1(before)} → ${rec.score}${bumped}\n现在：${tierOf(rec.score, tiers).say}\n（${feel}）`;
      },
    };
  }

  private listTool(): ToolDef {
    return {
      name: 'humanlike_affinity_list',
      description: '看看你心里排前面的几个人。想知道"我跟他熟不熟"的全局时用。',
      tags: ['read'],
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      handler: async () => {
        const rows = Object.entries(this.data.people)
          .map(([id, rec]) => ({ id, rec, score: this.scoreOf(id, rec) }))
          .sort((a, b) => b.score - a.score);
        if (!rows.length) return '还没有记下任何人。';
        const top = rows.slice(0, 25);
        const lines = top.map(({ id, rec, score }, i) => {
          // 固定的那个人没有档位
          const label = this.isFavored(id) ? '固定' : tierOf(score, this.tiers()).name;
          const tagPart = rec.tags?.length ? ` · [${rec.tags.join('/')}]` : '';
          return `${i + 1}. ${id} — ${round1(score)} 分 · ${label} · 聊过 ${rec.msgs} 句${tagPart}`;
        });
        if (rows.length > top.length) lines.push(`…另外还有 ${rows.length - top.length} 个人`);
        return lines.join('\n');
      },
    };
  }

  private groupVibeTool(): ToolDef {
    return {
      ...GROUP_VIBE_DECL,
      handler: async (args) => {
        const action = String(args.action ?? '').trim();
        const groups = (this.data.groups ??= {});
        if (action === 'list') {
          const entries = Object.entries(groups).slice(0, 15);
          if (!entries.length) return '还没有记过任何群的氛围卡。';
          return entries.map(([gid, g], i) => {
            const title = g.name ? `${g.name}(${gid})` : gid;
            return `${i + 1}. ${title} — ${g.vibe || '未写画风'}${g.notes ? ` · ${g.notes}` : ''}`;
          }).join('\n');
        }
        const gid = normalizeAccountId(args.groupId);
        if (!gid) return '[bad input] 请提供有效的 groupId（群号或频道 ID）';
        if (action === 'get') {
          const g = groups[gid];
          if (!g) return `群 ${gid} 还没记过氛围卡，先观察聊两句再记。`;
          const parts = [`群 ${g.name ? `${g.name}(${gid})` : gid}`];
          if (g.vibe) parts.push(`画风：${g.vibe}`);
          if (g.notes) parts.push(`梗与雷区：${g.notes}`);
          const roleLine = formatGroupRoles(g.roles);
          if (roleLine) parts.push(`群内角色：${roleLine}`);
          return parts.join('\n');
        }
        if (action === 'set') {
          const cur: GroupVibe = groups[gid] ?? { updatedAt: nowIso(this.opts.timezone) };
          if (typeof args.name === 'string') {
            const v = args.name.replace(/\s+/g, ' ').trim().slice(0, 24);
            if (v) cur.name = v; else delete cur.name;
          }
          if (typeof args.vibe === 'string') {
            const v = args.vibe.replace(/\s+/g, ' ').trim().slice(0, 40);
            if (v) cur.vibe = v; else delete cur.vibe;
          }
          if (typeof args.notes === 'string') {
            const v = args.notes.replace(/\s+/g, ' ').trim().slice(0, 60);
            if (v) cur.notes = v; else delete cur.notes;
          }
          if (typeof args.mood === 'string') {
            const v = args.mood.replace(/\s+/g, ' ').trim().slice(0, 20);
            if (v) { cur.mood = v; cur.moodAt = nowIso(this.opts.timezone); }
            else { delete cur.mood; delete cur.moodAt; }
          }
          if (typeof args.roleMember === 'string') {
            const member = args.roleMember.replace(/\s+/g, ' ').trim().slice(0, 16);
            if (member) {
              const roles = { ...(cur.roles ?? {}) };
              const label = typeof args.roleLabel === 'string' ? args.roleLabel.replace(/\s+/g, ' ').trim().slice(0, 20) : '';
              if (label) {
                roles[member] = label;
                const keys = Object.keys(roles);
                if (keys.length > 8) delete roles[keys[0]!];
              } else {
                delete roles[member];
              }
              if (Object.keys(roles).length) cur.roles = roles;
              else delete cur.roles;
            }
          }
          cur.updatedAt = nowIso(this.opts.timezone);
          if (!cur.name && !cur.vibe && !cur.notes && !cur.roles && !cur.mood) {
            delete groups[gid];
            this.save();
            return `已清空群 ${gid} 的氛围卡。`;
          }
          groups[gid] = cur;
          this.save();
          const roleSummary = formatGroupRoles(cur.roles);
          return `已更新群 ${cur.name ? `${cur.name}(${gid})` : gid} 氛围卡：${cur.vibe || '（无画风）'}${cur.notes ? `；${cur.notes}` : ''}${roleSummary ? `；角色：${roleSummary}` : ''}。`;
        }
        return '[bad input] action 只支持 get、set、list';
      },
    };
  }

  /** 返回指定群聊的极简角色关系网一行（未记过返回空串，零 token 占用）。 */
  groupRolesHint(groupId: string): string {
    const gid = normalizeAccountId(groupId);
    if (!gid) return '';
    return formatGroupRoles(this.data.groups?.[gid]?.roles);
  }

  /** Studio 面板：新增或更新某群内的角色标签。 */
  upsertGroupRole(groupId: string, member: string, label: string): string {
    const gid = normalizeAccountId(groupId);
    const m = String(member ?? '').trim().slice(0, 24);
    const l = String(label ?? '').trim().slice(0, 20);
    if (!gid || !m || !l) throw new Error('群号、成员名与角色标签均不能为空');
    this.data.groups ??= {};
    const cur = this.data.groups[gid] ?? { vibe: '', topics: [], updatedAt: new Date().toISOString() };
    const roles = { ...(cur.roles ?? {}) };
    if (!(m in roles) && Object.keys(roles).length >= 8) delete roles[Object.keys(roles)[0]];
    roles[m] = l;
    this.data.groups[gid] = { ...cur, roles, updatedAt: new Date().toISOString() };
    this.save();
    return `已更新群 ${gid} 角色印象：${m}(${l})`;
  }

  /** Studio 面板：删除某群内的一条角色标签。 */
  removeGroupRole(groupId: string, member: string): string {
    const gid = normalizeAccountId(groupId);
    const m = String(member ?? '').trim();
    if (!gid || !m || !this.data.groups?.[gid]?.roles?.[m]) return '未找到对应群角色标签。';
    delete this.data.groups[gid].roles![m];
    this.data.groups[gid].updatedAt = new Date().toISOString();
    this.save();
    return `已移除群 ${gid} 角色印象：${m}`;
  }

  /** 群聊社交冷暖轻提示：不暴露分数，只给极轻态度暗线（不待见的人不勉强热络，熟人放开接梗）。 */
  socialWarmthHint(account: string): string {
    const acc = normalizeAccountId(account);
    if (!acc || acc === normalizeAccountId(this.opts.cfg.favoredId)) return '';
    const p = this.data.people[acc];
    if (!p) return '';
    if (p.score <= 5) return '刚才说话的人你平时不太待见，别勉强热络，回一两个字或直接略过都行。';
    if (p.score >= 55) return '刚才说话的是很熟的朋友，接梗或吐槽可以放开自然些。';
    return '';
  }

  /** 当前发言人的称呼与雷点精准 1 行提示（跳过 favoredId，因 favoredLine 已覆盖）。 */
  speakerBrief(account: string): string {
    const acc = normalizeAccountId(account);
    if (!acc || acc === normalizeAccountId(this.opts.cfg.favoredId)) return '';
    const p = this.data.people[acc];
    if (!p) return '';
    const parts: string[] = [];
    if (p.callAs) parts.push(`称呼「${p.callAs}」`);
    if (p.avoid) parts.push(`避开雷点：${p.avoid}`);
    return parts.length ? `当前对象备注：${parts.join('；')}。` : '';
  }

  /** 只读人物档案简报：称呼、雷点、标签。没有记录或全空时返回 null。 */
  personProfile(account: string): { callAs?: string; avoid?: string; tags: string[] } | null {
    // 与写入方同一套账号归一化：private:11111 和 11111 指向同一份档案。
    const acc = personId(account);
    if (!acc) return null;
    const p = this.data.people[acc];
    if (!p) return null;
    const tags = (p.tags ?? []).slice(0, 6);
    if (!p.callAs && !p.avoid && !tags.length) return null;
    return { callAs: p.callAs, avoid: p.avoid, tags };
  }

  /** 返回群内 45 分钟 TTL 内的短期气氛备注（过期自动静默，零 token 占用）。 */
  groupMoodHint(groupId: string, nowMs = Date.now()): string {
    const gid = normalizeAccountId(groupId);
    if (!gid) return '';
    const g = this.data.groups?.[gid];
    if (!g?.mood || !g.moodAt) return '';
    const at = Date.parse(g.moodAt);
    if (!Number.isFinite(at) || nowMs - at > 45 * 60_000) return '';
    return `群内当下气氛：${g.mood}。`;
  }
}

function formatGroupRoles(roles: Record<string, string> | undefined): string {
  if (!roles || typeof roles !== 'object') return '';
  return Object.entries(roles)
    .filter(([k, v]) => k && v)
    .slice(0, 8)
    .map(([k, v]) => `${k}(${v})`)
    .join('、');
}

const GROUP_VIBE_DECL: Omit<ToolDef, 'handler'> = {
  name: 'humanlike_group_vibe',
  description:
    '读写跨平台群聊/频道氛围卡（支持 QQ 群号、Discord 频道/服务器 ID、Telegram chat_id、微信群 ID 等）。'
    + '用来记住不同群的画风、常玩梗或雷区（如「摸鱼游戏群、每晚十点开黑」「技术群别刷屏」），不常驻前缀，进群按需看。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['get', 'set', 'list'], description: 'get=查指定群；set=更新/清除群氛围；list=列出记过的群。' },
      groupId: { type: 'string', description: '群号或频道 ID（get/set 时必填）。' },
      name: { type: 'string', description: 'set 可选：群名或备注（最多 24 字；传空串清除）。' },
      vibe: { type: 'string', description: 'set 可选：群画风/气氛（如：摸鱼游戏群、爱阴阳反串，最多 40 字；传空串清除）。' },
      notes: { type: 'string', description: 'set 可选：常玩梗、活跃习惯或雷区（最多 60 字；传空串清除）。' },
      roleMember: { type: 'string', description: 'set 可选：群内熟人名字/称呼（最多 16 字），配合 roleLabel 记下他在群里的角色。' },
      roleLabel: { type: 'string', description: 'set 可选：该群友的角色标签（如：架构大佬、开黑搭子，最多 20 字；传空串删除）。' },
      mood: { type: 'string', description: 'set 可选：群内当下短期气氛（如：刚吵完架有点僵、大家在起哄，最多 20 字，45 分钟自动过期；传空串清除）。' },
    },
    required: ['action'],
  },
};

/** 全部工具的声明;自描述要列出 tools() 能返回的每一个。 */
export function affinityToolDecls(cfg: AffinityConfigSection, favoredId: number | string): ReadonlyArray<Omit<ToolDef, 'handler'>> {
  const normFav = normalizeAccountId(favoredId);
  const favoredHint = normFav === null ? '' : `分数固定的那个人是 ${normFav}。`;
  return [
  {
    name: 'humanlike_affinity_get',
    description:
      '查某个账号跟你的交情：多少分、什么档位、该用什么态度对他；若传了 groupId 还会顺带返回该群的氛围卡。'
      + '这段上下文里查过的人不用再查，分数变了以 adjust 的返回为准。同步新消息的普通互动加分，重复查询不加分。'
      + '支持任意平台账号标识（如 QQ 号、Discord/Telegram/微信/飞书 ID、console 等），一般显示在消息发送者括号或元数据里。',
    tags: ['write', 'snapshot'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        account: { type: 'string', description: `对方的账号标识（支持各平台 ID、QQ 号等）。${favoredHint}` },
        qq: { type: 'integer', description: `${QQ_PARAM_DESC}${favoredHint}` },
        groupId: { type: 'string', description: '可选：当前所在群号或频道 ID，填了会一并带上该群的氛围卡，省一次工具调用。' },
      },
    },
  },
  {
    name: 'humanlike_affinity_adjust',
    description:
      '记一笔交情的变化。他做了让你高兴或生气的事，就调一下他的分数，并写一句为什么。'
      + `普通搭话已由事件库自动记分，不要再手动加；每日加分上限 ${cfg.dailyGainCap}。参考：夸你／说好话 +${cfg.gainPraise}；`
      + `跟你分享他自己的事 +${cfg.gainShare}；骂你（笨／傻／滚）-${cfg.lossInsult}；`
      + `**${cfg.lossHarshNote} -${cfg.lossHarsh}**；命令式使唤 -${cfg.lossCommand}。`
      + '别为了讨好谁乱加分——你现在怎么记的，以后就怎么对他。',
    tags: ['write'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        account: { type: 'string', description: '对方的账号标识（支持各平台 ID、QQ 号等）。' },
        qq: { type: 'integer', description: QQ_PARAM_DESC },
        delta: { type: 'number', description: '变化量，正数涨、负数跌。一次不要超过 ±3；仅改印象标签时可填 0。' },
        reason: { type: 'string', description: '为什么变。一句话。他看不到，是给你自己以后看的。' },
        addTag: { type: 'string', description: '可选：给对方加一个简短印象/圈子标签（如：爱钓鱼、打瓦搭子、夜猫子，最多 12 字）。' },
        removeTag: { type: 'string', description: '可选：移除一个已有印象标签。' },
        callAs: { type: 'string', description: '可选：记住平时怎么称呼对方（如：哥、老王，最多 12 字；传空串可清除）。' },
        avoid: { type: 'string', description: '可选：记住对方的雷点或别提的事（如：讨厌香菜，最多 24 字；传空串可清除）。' },
      },
      required: ['delta'],
    },
  },
  {
    name: 'humanlike_affinity_list',
    description: '看看你心里排前面的几个人。想知道"我跟他熟不熟"的全局时用。',
    tags: ['read'],
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
  GROUP_VIBE_DECL,
];
}
