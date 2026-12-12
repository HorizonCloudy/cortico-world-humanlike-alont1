/**
 * Vendored from cortico-world-feeling@0.3.12 (MIT, Copyright (c) 2026 szhiyu).
 * 本文件是上游引擎副本，改动请同步到 src/modules/feeling/world.ts 的适配层；许可证见同目录 LICENSE。
 *
 * 情绪 World：八条会自己退潮的情绪轴。
 *
 * 跟「好感度」那种账本的根本区别：
 *   · 账本记的是**别人做了什么**，换算成一个分数，再决定用什么态度——所以要理由，所以不会自己变回去。
 *   · 这里记的是**她此刻在什么状态**，会自己往回落，不需要谁道歉也不需要谁哄。
 *
 * 所以这个文件里没有 QQ 号，没有「谁值几分」，也没有任何「他对你做了什么所以你要怎样」。
 * 情绪是她的，不属于任何人。
 *
 * 落盘只有一个文件，不联网、不读事件库、不碰 Persona Memory。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolDef, ToolSpec, World, WorldWebUiDecl, WorldHost } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import {
  AXES, AXIS_BY_KEY, AXIS_KEYS, CHEER_AXES, DYADS, FEELING_CONFIG_GROUP, FEELING_DEFAULTS, NEGATIVE_KEYS,
  type AxisSpec, type FeelingConfigSection,
} from './config.ts';

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

/** 面板推送间隔。5 秒够「实时」，又不至于让浏览器一直重画。 */
const PANEL_TICK_MS = 5_000;
/** 历史采样间隔：5 分钟一个点，24 小时正好 288 点。 */
const SAMPLE_MS = 300_000;
const HISTORY_MS = 24 * 3_600_000;

/** 一条轴的存档。只存「记录那一刻的值」和「那一刻是什么时候」，现在的值靠算。 */
interface AxisState {
  /** 记录时刻的值，0~1 */
  v: number;
  /** 记录时刻，ISO 字符串 */
  at: string;
  /** 有原因的情绪保持到这个时刻之前不衰减；过后从这一刻重新开始淡 */
  causeUntil?: string;
}

/** 一条「为什么」。她主动查才看得到，不会自己钻进提示词。 */
interface FeelingNote {
  at: string;
  why: string;
  /** 那一下动了哪几条轴、动了多少 */
  moved: Record<string, number>;
  /** 这次为什么动：按轴的正负极性粗分。只存不用，留给以后查账 */
  appraisal?: 'positive' | 'negative' | 'mixed';
  /** 显著度 0~1：动的幅度和。只存不用 */
  salience?: number;
}

/**
 * 心里一动的那些：喜悦、信任、期待里但凡有一条是往上走的，就算好事。
 *
 * 为什么要把好事单独拎出来：原来所有「为什么」一视同仁，七天后全清掉。
 * 可「他夸我了」和「有人拿我身体说下流话」不该一个待遇——后者该淡，
 * 前者隔很久想起来还是暖的。
 */
const GOOD_KEYS: ReadonlySet<string> = new Set(['joy', 'trust', 'anticipation']);

function isGoodNote(note: FeelingNote): boolean {
  return Object.entries(note.moved).some(([k, d]) => GOOD_KEYS.has(k) && d > 0);
}

/** 历史采样：[时刻, 效价(-1~1), 唤醒(-1~1)]。只给面板画曲线，不进提示词。 */
type Sample = [number, number, number];

interface FeelingFile {
  version: 1;
  axes: Record<string, AxisState>;
  notes: FeelingNote[];
  history?: Sample[];
  /** 上一次主动提醒她记账的时刻。只为节流，不进提示词 */
  nudgeAt?: string;
  /** 提醒计数所在的本地日期（YYYY-MM-DD）。跨天就把次数归零 */
  nudgeDay?: string;
  /** 这一天已经提醒过几次。只给「一天最多几次」用，不进提示词 */
  nudgeDayCount?: number;
  /** 最后一次拨动情绪的时刻（不管写没写 why）。用来算「账本空多久了」 */
  lastMovedAt?: string;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/**
 * 本地日期的键（YYYY-MM-DD），用来给「一天最多几次」划天。
 *
 * 用本地时间而不是 UTC：人算「今天」算的是自己过的这一天。
 * 服务器时区和人差八小时的话，用 UTC 会把凌晨算进前一天。
 */
function localDayKey(ms: number): string {
  const d = new Date(ms);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * 冷却之后的实际值。
 *
 * 这是整个扩展的关键：不靠定时器往前推，而是每次读的时候现算——
 * `基线 + (记录值 - 基线) × 0.5^(过去的时间 / 半衰期)`。
 * 好处是进程停了一整天、甚至关机三天，再打开也是对的，不需要补跑。
 *
 * `axisScale` 是这条轴自己的额外倍率（反刍时负面轴会大于 1）。
 * `speed` 是「散得多快」：1＝按表里的半衰期，0.5＝半衰期减半（快一倍）。
 * 两个分开传，因为反向：反刍要慢（>1），心情好要快（<1），塞进同一个数会被
 * `Math.max(1, …)` 把小于 1 的那边吃掉。
 */
export function decayed(spec: AxisSpec, state: AxisState | undefined, nowMs: number, scale: number, axisScale = 1, speed = 1): number {
  if (!state) return spec.base;
  const at = Date.parse(state.at);
  if (!Number.isFinite(at)) return spec.base;
  // 有原因的情绪：原因还在时保持记录值；原因结束后从那一刻重新起算，避免突然下坠。
  const causeUntil = state.causeUntil ? Date.parse(state.causeUntil) : Number.NaN;
  if (Number.isFinite(causeUntil) && nowMs < causeUntil) return clamp(state.v, 0, 1);
  const startMs = Number.isFinite(causeUntil) ? Math.max(at, causeUntil) : at;
  const fast = clamp(speed, 0.05, 1);
  const halfMinutes = Math.max(1, spec.halfLife * Math.max(0.1, scale) * Math.max(1, axisScale) * fast);
  const halfMs = halfMinutes * 60_000;
  const elapsed = Math.max(0, nowMs - startMs);
  const factor = Math.pow(0.5, elapsed / halfMs);
  return clamp(spec.base + (state.v - spec.base) * factor, 0, 1);
}

export interface FeelingRow {
  spec: AxisSpec;
  /** 现在这一刻的值 */
  v: number;
  /** 跟基线差多少：正＝有这股，负＝比平常还低 */
  dev: number;
}

/** 惯性后的写入值：不一步跳到目标，只走目标差的 mix（1＝直接写入）。 */
export function blendedNext(current: number, delta: number, mix: number): number {
  const target = clamp(current + delta, 0, 1);
  return clamp(current + (target - current) * clamp(mix, 0.2, 1), 0, 1);
}

/** 一条 note 的粗分类：极性看轴（负面轴取反），显著度看幅度和。只存不用。 */
export function summarizeMove(moved: Record<string, number>): { appraisal: 'positive' | 'negative' | 'mixed'; salience: number } {
  const impact = Object.entries(moved).reduce((sum, [key, delta]) => sum + (NEGATIVE_KEYS.has(key) ? -delta : delta), 0);
  return {
    appraisal: impact > 0.05 ? 'positive' : impact < -0.05 ? 'negative' : 'mixed',
    salience: round2(Math.min(1, Object.values(moved).reduce((sum, delta) => sum + Math.abs(delta), 0))),
  };
}

export interface HeldLabel { key: string; at: number }

/** 心情词保持：最上面那条至少挂 holdMinutes（若它仍明显），防一两轮内来回抖。 */
export function holdTopLabel(
  picked: FeelingRow[],
  rows: FeelingRow[],
  held: HeldLabel | null,
  nowMs: number,
  opts: { holdMinutes: number; floor: number },
): { picked: FeelingRow[]; held: HeldLabel | null } {
  const top = picked[0];
  if (!top) return { picked, held };
  if (opts.holdMinutes <= 0) return { picked, held: { key: top.spec.key, at: nowMs } };
  const canHold = held !== null && held.key !== top.spec.key && nowMs - held.at < opts.holdMinutes * 60_000;
  const heldRow = canHold ? rows.find((row) => row.spec.key === held!.key) : undefined;
  if (canHold && heldRow && heldRow.dev >= Math.max(0.01, opts.floor)) {
    return { picked: [heldRow, ...picked.slice(1).filter((row) => row.spec.key !== heldRow.spec.key)], held };
  }
  if (!held || held.key !== top.spec.key) return { picked, held: { key: top.spec.key, at: nowMs } };
  return { picked, held };
}

/** PAD 投影：三条粗略的坐标，只给面板看，不进提示词。 */
export interface PadView {
  /** 心情 -1~1：负＝难受，正＝舒服（学术名叫效价） */
  valence: number;
  /** 劲头 -1~1：低＝没劲，高＝来劲（学术名叫唤醒） */
  arousal: number;
  /** 底气 -1~1：低＝缩着，高＝撑得住（学术名叫支配感） */
  dominance: number;
}

/** 把这会儿的状态说成一句人话。面板顶上那一行就是它。 */
export interface ToneView {
  /** 一个词：平常 / 烦躁 / 心慌 / 郁闷 …… */
  word: string;
  /** 一句话解释这个词在这儿是什么意思（不是要求，是描述） */
  hint: string;
}

// ── 工具声明 ──────────────────────────────────────────────────────────────
// 声明单独抽出来：自描述（describe.json）和运行时 tools() 用同一份，免得两处漂。

const NOW_SPEC: ToolSpec = {
  name: 'feeling_now',
  description:
    '看自己此刻的状态：哪几条情绪还没退、各有多满、最近一次是因为什么。'
    + '想确认「我现在到底什么心情」时用。同一轮里看过一次就不用反复看——它会自己变，但不会变得那么快。',
  tags: ['read'],
  parameters: { type: 'object', additionalProperties: false, properties: {} },
};

const FEEL_SPEC: ToolSpec = {
  name: 'feeling_feel',
  description:
    '改一改此刻的情绪。发生了让你动一下的事，就把动的那几条往上或往下拨一点，why 里写一句为什么。'
    + '什么时候该拨：被夸得心里一热、被逗笑、被一句话戳到、等着什么等到发慌、听说谁出了事、累到不想接话。'
    + '键：joy 喜悦、trust 信任、fear 不安、surprise 惊讶、sadness 难过、disgust 厌恶、anger 愤怒、anticipation 期待。'
    + '一条最多拨 ±0.6，太多就假了。'
    + '一天真正动心的时候没几次，三五回就到顶，没动就别动。'
    + 'why 写不写都行——情绪不欠谁一个解释；但写了，心里一动的那些会留很久，难受的过几天自己就淡了。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      changes: {
        type: 'object',
        description: '要动的轴和幅度。例：{"joy": 0.4, "sadness": -0.2}。正数往上、负数往下。',
        additionalProperties: { type: 'number' },
      },
      why: {
        type: 'string',
        description: '一句话，为什么动。只留给你自己以后看，不会自动出现在你每轮的开头。',
      },
    },
    required: ['changes'],
  },
};

export function feelingToolSpecs(): ToolSpec[] {
  return [NOW_SPEC, FEEL_SPEC];
}

export class FeelingWorld implements World {
  readonly id = 'feeling';
  private data: FeelingFile = { version: 1, axes: {}, notes: [], history: [] };
  /** 前缀心情词的保持状态（只在内存里，重启即清）：防一两轮内来回抖 */
  private heldLabel: { key: string; at: number } | null = null;
  private host: WorldHost | null = null;
  private dirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly panelTimers = new Set<ReturnType<typeof setInterval>>();
  /** 账本空着时的提醒定时器。一天最多响一两回 */
  private nudgeTimer: ReturnType<typeof setInterval> | null = null;
  /** 启动后 60 秒的首次提醒；存句柄以便 stop() 清掉 */
  private firstNudgeTimer: ReturnType<typeof setTimeout> | null = null;
  /** 曲线采样定时器。只在面板开着时才记会断档，见 sample() 注释 */
  private sampleTimer: ReturnType<typeof setInterval> | null = null;
  /** 提醒正在推送中：慢推送时防止两个定时器重复推 */
  private nudging = false;
  private readonly startedAt = Date.now();
  private readonly file: string;
  private readonly opts: { cfg: FeelingConfigSection; dataDir: string };

  constructor(opts: { cfg: FeelingConfigSection; dataDir: string }) {
    this.opts = opts;
    this.file = join(opts.dataDir, 'feeling.json');
    this.load();
  }

  private get cfg(): FeelingConfigSection {
    return this.opts.cfg;
  }

  // ── 存盘 ────────────────────────────────────────────────────────────────

  private load(): void {
    try {
      if (!existsSync(this.file)) return;
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as FeelingFile;
      if (raw && typeof raw === 'object') {
        this.data = {
          version: 1,
          axes: raw.axes && typeof raw.axes === 'object' ? raw.axes : {},
          notes: Array.isArray(raw.notes) ? raw.notes.filter(n => n && typeof n.why === 'string') : [],
          history: Array.isArray(raw.history)
            ? raw.history.filter(s => Array.isArray(s) && s.length >= 3 && Number.isFinite(s[0])).slice(-400)
            : [],
          nudgeAt: typeof raw.nudgeAt === 'string' ? raw.nudgeAt : undefined,
          // 这两个必须跟着读回来：不读的话，Coop 一重启，今天已经问过几次就归零，
          // 「一天最多几次」等于只在同一次运行里有效。
          nudgeDay: typeof raw.nudgeDay === 'string' ? raw.nudgeDay : undefined,
          nudgeDayCount: Number.isFinite(raw.nudgeDayCount) ? Number(raw.nudgeDayCount) : undefined,
          lastMovedAt: typeof raw.lastMovedAt === 'string' ? raw.lastMovedAt : undefined,
        };
      }
    } catch (e) {
      this.host?.log.warn(`情绪文件读取失败，从基线开始: ${String(e)}`);
    }
  }

  /** 攒 300ms 再落盘：一轮对话里可能连着调两次工具。 */
  private save(): void {
    this.dirty = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => this.flush(), 300);
  }

  /** 人味本地适配。备份前同步情绪状态，不改变上游引擎的生命周期。 */
  flushPending(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flush();
    if (this.dirty) throw new Error('情绪状态未写入，已停止备份操作');
  }

  private flush(): void {
    this.flushTimer = null;
    if (!this.dirty) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const temporary = this.file + '.tmp';
      writeFileSync(temporary, JSON.stringify(this.data, null, 1), 'utf8');
      renameSync(temporary, this.file);
      this.dirty = false;
    } catch (e) {
      this.host?.log.error(`情绪落盘失败: ${String(e)}`);
    }
  }

  // ── 读数 ────────────────────────────────────────────────────────────────

  /**
   * 反刍：负面情绪挂着没散，让它退得更慢。
   *
   * 判据不用读事件库——只看两条：①有负面轴明显高于基线；②**最近一条真正拨动了
   * 负面情绪的**「为什么」已经是 N 小时前。一条难受的记录挂了三个小时还在，那基本就是了。
   * 只在其后 24 小时内起作用，避免她一直沉在里头出不来。
   *
   * 为什么不直接取最后一条笔记：最后一条可能是好事（「他夸我了」）。
   * 拿它当反刍原因，会写出「几小时前那件事还没散：他夸我了」这种怪话。
   */
  private rumination(nowMs: number): { scale: number; why: string } {
    const off = { scale: 1, why: '' };
    if (!this.cfg.ruminationOn) return off;
    const last = this.lastNegativeNote();
    if (!last) return off;
    const at = Date.parse(last.at);
    if (!Number.isFinite(at)) return off;
    const hours = (nowMs - at) / 3_600_000;
    if (hours < Math.max(1, this.cfg.ruminationAfterHours) || hours > 24) return off;

    const high = this.snapshot(nowMs, 1).some(row => NEGATIVE_KEYS.has(row.spec.key) && row.dev >= 0.12);
    if (!high) return off;

    const scale = clamp(this.cfg.ruminationSlowdown, 1, 12);
    if (scale <= 1) return off;
    return { scale, why: `${Math.round(hours)} 小时前那件事还没散：${last.why.slice(0, 40)}` };
  }

  /** 最近一条真正把负面轴往上拨过的笔记。反刍只认它，正面的事不能当难受的原因。 */
  private lastNegativeNote(): FeelingNote | undefined {
    const notes = this.data.notes ?? [];
    for (let i = notes.length - 1; i >= 0; i--) {
      const note = notes[i];
      if (!note.why) continue;
      const moved = note.moved ?? {};
      for (const [key, delta] of Object.entries(moved)) {
        if (NEGATIVE_KEYS.has(key) && delta > 0) return note;
      }
    }
    return undefined;
  }

  /**
   * 心情好的时候，难受的散得快。
   *
   * 为什么不做「开心就把难过扣掉」：那会变成投币机器——你一高兴她就没事了，
   * 跟「她自己真实的反应」正好相反。人高兴起来是**忘得快**，不是那件事没发生过。
   * 所以只在衰减速度上做文章，账本一个字都不动。
   *
   * 只看喜悦和信任，信任只算一半（权重在 CHEER_AXES 里）。这两条本身不受这个倍率
   * 影响，不会自己咬自己。期待不算——等着什么等到发慌的时候期待也很高，
   * 那会儿该记得更牢，不是更快忘。
   *
   * 一个刻意的副作用：倍率按**此刻**的喜悦／信任倒推过去那一段，不做逐时积分。
   * 所以开心劲儿过去之后，难过的读数会慢慢回来一点——不开心了，那点堵心又冒头。
   * 人本来就这样。真做积分要额外记一份账，为这点差别不值。
   */
  private goodMoodSpeed(nowMs: number): number {
    const fastestRaw = Number(this.cfg.cheerFastest);
    // 缺失（老配置）时退回**默认的 0.5**，不是 1——1 的意思是「不加速」，
    // 退回 1 等于升级上来的人全都静默关掉这个功能。
    const fastest = clamp(Number.isFinite(fastestRaw) ? fastestRaw : FEELING_DEFAULTS.cheerFastest, 0.2, 1);
    // 只有**明确关掉**才算关。老配置里没有这个字段（undefined），要按默认开走。
    if (this.cfg.cheerOn === false || fastest >= 1) return 1;
    const atRaw = Number(this.cfg.cheerAt);
    const at = clamp(Number.isFinite(atRaw) ? atRaw : FEELING_DEFAULTS.cheerAt, 0.01, 1);
    let gain = 0;
    for (const axis of CHEER_AXES) {
      const spec = AXIS_BY_KEY.get(axis.key);
      if (!spec) continue;
      gain += Math.max(0, decayed(spec, this.data.axes[axis.key], nowMs, this.cfg.halfLifeScale) - spec.base) * axis.weight;
    }
    if (gain <= at) return 1;
    // 再高出 0.35 就拉满：真的高兴的时候，喜悦和信任加起来轻松过 0.6
    const strength = Math.min(1, (gain - at) / 0.35);
    return 1 - (1 - fastest) * strength;
  }

  /**
   * 单条轴此刻的读数：带反刍倍率和「心情好加速」，跟面板、提示词是同一个口径。
   *
   * 写入（feeling_feel）必须用它算「当前值」——用不带倍率的 decayed() 会跟显示对不上：
   * 反刍中读数被放慢衰减抬高了，写入却从朴素值起算，拨一下显示反而降。
   */
  private currentOf(key: string, nowMs: number): number {
    const spec = AXIS_BY_KEY.get(key);
    if (!spec) return 0;
    const negative = NEGATIVE_KEYS.has(key);
    const axisScale = negative ? this.rumination(nowMs).scale : 1;
    const speed = negative ? this.goodMoodSpeed(nowMs) : 1;
    return decayed(spec, this.data.axes[key], nowMs, this.cfg.halfLifeScale, axisScale, speed);
  }

  private snapshot(nowMs: number, axisScale = 1): FeelingRow[] {
    const cheer = this.goodMoodSpeed(nowMs);
    return AXES.map(spec => {
      const negative = NEGATIVE_KEYS.has(spec.key);
      const own = negative ? axisScale : 1;
      const v = decayed(spec, this.data.axes[spec.key], nowMs, this.cfg.halfLifeScale, own, negative ? cheer : 1);
      return { spec, v, dev: v - spec.base };
    });
  }

  /** 只报「有的」那几条：高于基线且过阈值。没有情绪不需要播报。 */
  private activeRows(nowMs: number): FeelingRow[] {
    const floor = Math.max(0.01, this.cfg.promptFloor);
    return this.rows(nowMs)
      .filter(row => row.dev >= floor)
      .sort((a, b) => b.dev - a.dev);
  }

  /** 带上反刍倍率的快照。面板、提示词、工具读数都走这里，三处才不会各说各的。 */
  private rows(nowMs: number): FeelingRow[] {
    return this.snapshot(nowMs, this.rumination(nowMs).scale);
  }

  /**
   * 写进提示词的那一行。
   *
   * 先取心境（留得久的），再用最强的一条情绪补一条：这样她读到的是
   * 「有点沉，刚被呛了一下」，而不是八个数一起摆出来。
   */
  private barsText(nowMs: number): string {
    const rows = this.activeRows(nowMs);
    if (!rows.length) { this.heldLabel = null; return '（此刻很平，没什么起伏。）'; }
    const mood = rows.filter(row => row.spec.layer === 'mood').slice(0, 2);
    const acute = rows.filter(row => row.spec.layer === 'emotion').slice(0, 1);
    const result = holdTopLabel([...mood, ...acute], rows, this.heldLabel, nowMs, {
      holdMinutes: Math.max(0, this.cfg.labelHoldMinutes),
      floor: Math.max(0.01, this.cfg.promptFloor),
    });
    this.heldLabel = result.held;
    return result.picked.map(row => `${row.spec.label} ${Math.round(row.v * 100)}%`).join('、');
  }

  /** 轮上相邻的两条叠在一起，才是那种说不清的感觉。 */
  private mixText(nowMs: number): string {
    const hot = this.activeRows(nowMs).filter(row => row.dev >= 0.08).slice(0, 2);
    if (hot.length < 2) return '';
    const key = hot.map(row => row.spec.key).sort().join('|');
    const name = DYADS[key];
    if (!name) return '';
    return `（${hot[0]!.spec.label}和${hot[1]!.spec.label}叠着，是「${name}」那一种。）`;
  }

  /**
   * 把八条轴投影成 PAD 三个数。
   *
   * 为什么要有这一步：愤怒和不安在八轴上都是「负性 + 高唤醒」，光看八条分不开；
   * 心理学上区分它俩靠的是第三个维度——支配感（愤怒是我要顶回去，不安是我被压着）。
   * 这三个数**只进面板**，不进提示词：她读不懂抽象坐标，而且多写一行就是多花钱。
   */
  private padOf(rows: FeelingRow[]): PadView {
    // 分母用固定的「参考强度」而不是八条系数之和。
    // 用系数和会把强度稀释掉：难过一条拨到 60%，除以全部八条只剩 −0.18，看着像没事。
    // 1.2 的取法：单条轴拨满（dev=1）能到 ±0.75～±0.83，两条同向叠起来才顶到 1。
    const REF = 1.2;
    let nv = 0, na = 0, nd = 0;
    for (const row of rows) {
      const [v, a, d] = row.spec.pad;
      nv += v * row.dev;
      na += a * row.dev;
      nd += d * row.dev;
    }
    const to = (n: number) => clamp(n / REF, -1, 1);
    return { valence: to(nv), arousal: to(na), dominance: to(nd) };
  }

  /**
   * 把三个坐标再翻译成一个词。
   *
   * 面板上写「效价 -0.38 / 唤醒 0.52 / 支配 -0.61」没人看得懂，写「心慌」就都懂了。
   * 分歧点是支配感：同样「难受 + 来劲」，撑着的是火，缩着的是紧——这正是八条轴分不开的地方。
   */
  private toneOf(pad: PadView): ToneView {
    const t = 0.12;
    const down = pad.valence < -t;
    const up = pad.valence > t;
    const hot = pad.arousal > t;
    const cool = pad.arousal < -t;
    const hold = pad.dominance > t;

    if (down && hot) {
      return hold
        ? { word: '烦躁', hint: '想顶回去，话会变短、变硬。' }
        : { word: '心慌', hint: '怕说错，会往回缩，话里会带保留。' };
    }
    if (down && cool) return { word: '郁闷', hint: '话少，不想解释，也不想被追问。' };
    if (down) return hold
      ? { word: '烦闷', hint: '有点堵，说不上具体是哪件事。' }
      : { word: '有点烦闷', hint: '提不起劲开口，但也没到难受。' };
    if (up && hot) return { word: '开心', hint: '话会多，愿意接梗，也愿意自己起头。' };
    if (up && cool) return { word: '轻松', hint: '不急也不淡，是最舒服的那种平。' };
    if (up) return { word: '舒服', hint: '偏亮，但没多大起伏。' };
    if (hot) return { word: '有点来劲', hint: '没特别高兴，但静不下来。' };
    if (cool) return { word: '懒散', hint: '没什么想做的，也没有谁惹她。' };
    return { word: '平常', hint: '没什么起伏。大部分时候本来就是这样，不是「没情绪」。' };
  }

  /**
   * 一条轴现在算「多少」。面板上用文字代替百分比，理由同上：数字看不出轻重。
   *
   * 分界跟着 `promptFloor` 走——阈值以下本来就不会进她的上下文，面板上也该轻描淡写。
   */
  private levelWord(dev: number): string {
    const floor = Math.max(0.01, this.cfg.promptFloor);
    if (dev >= 0.45) return '很强';
    if (dev >= 0.25) return '明显';
    if (dev >= floor) return '有一点';
    if (dev <= -0.15) return '比平常低';
    return '平常';
  }

  /**
   * 清掉过期的「为什么」。
   *
   * 分两池走：难受的和中性的照老规矩（超过 noteDays 天、超过 keepNotes 条就清）；
   * 开心的单独留一份（最多 keepGoodNotes 条，不按天数清）。
   * 留旧账只会让她反复回放同一件事——但好事不算旧账。
   */
  private pruneNotes(nowMs: number): void {
    const keep = Math.max(0, Math.floor(this.cfg.keepNotes));
    if (keep === 0) {
      if (this.data.notes.length) { this.data.notes = []; this.save(); }
      return;
    }
    const days = Math.max(1, this.cfg.noteDays);
    const cutoff = nowMs - days * 86_400_000;
    // 缺配置或写坏了就当 0：退化成「跟以前一样全清」，不猜、也不会把好事误删
    const goodKeepRaw = Math.floor(Number(this.cfg.keepGoodNotes));
    const goodKeep = Number.isFinite(goodKeepRaw) && goodKeepRaw > 0 ? goodKeepRaw : 0;

    const good: FeelingNote[] = [];
    const rest: FeelingNote[] = [];
    for (const note of this.data.notes) {
      (goodKeep > 0 && isGoodNote(note) ? good : rest).push(note);
    }

    const keptRest = rest.filter(note => {
      const at = Date.parse(note.at);
      return Number.isFinite(at) && at >= cutoff;
    });
    const trimmedRest = keptRest.length > keep ? keptRest.slice(-keep) : keptRest;
    const trimmedGood = good.length > goodKeep ? good.slice(-goodKeep) : good;

    // 两池各自有序，合起来得按时间重排——后面好几处都靠 notes.at(-1) 拿最近一条
    const merged = [...trimmedGood, ...trimmedRest].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const changed = merged.length !== this.data.notes.length
      || merged.some((note, i) => note !== this.data.notes[i]);
    if (changed) {
      this.data.notes = merged;
      this.save();
    }
  }

  /**
   * 最多 5 分钟记一个点，只给面板画曲线用。
   *
   * 由 start() 里的定时器驱动，面板关着也照跑——否则曲线只在有人看的时候才有，
   * 24 小时里会断出十几小时的空白。这个点**只进历史，不算她「记过」**，
   * 所以不影响该不该提醒她（见 idleHours）。
   */
  private sample(nowMs: number): void {
    const history = (this.data.history ??= []);
    const last = history.at(-1);
    if (last && nowMs - last[0] < SAMPLE_MS) {
      const fresh = history.filter(s => nowMs - s[0] <= HISTORY_MS);
      if (fresh.length !== history.length) this.data.history = fresh;
      return;
    }
    const pad = this.padOf(this.rows(nowMs));
    history.push([nowMs, round3(pad.valence), round3(pad.arousal)]);
    this.data.history = history.filter(s => nowMs - s[0] <= HISTORY_MS);
    this.save();
  }

  // ── World 契约 ──────────────────────────────────────────────────────────

  envPromptVars(): Record<string, string> {
    const nowMs = Date.now();
    this.pruneNotes(nowMs);
    this.sample(nowMs);
    return {
      'feeling.bars': this.barsText(nowMs),
      'feeling.mix': this.mixText(nowMs),
    };
  }

  tools(): ToolDef[] {
    return [
      { ...NOW_SPEC, handler: async () => this.describeNow() },
      { ...FEEL_SPEC, handler: async (args) => this.applyFeel(args) },
    ];
  }

  webUi(_language: Language = 'zh'): WorldWebUiDecl {
    return {
      config: [FEELING_CONFIG_GROUP],
      panels: [
        {
          id: 'live',
          title: '内在情绪 · 实时',
          description: '她这会儿是什么状态、八条情绪各有多满、最近一天的心情走势，还有她每次为什么动。',
          getMethods: ['snapshot', 'config'],
        },
      ],
      // 面板数据面：snapshot 给全量（含历史），config 给当前参数值。
      invoke: async (panel, method) => {
        if (panel !== 'live') throw new Error(`未知面板：${panel}`);
        const nowMs = Date.now();
        this.pruneNotes(nowMs);
        this.sample(nowMs);
        if (method === 'snapshot') return this.panelState(nowMs, true);
        if (method === 'config') return this.panelConfig();
        throw new Error(`未知方法：${method}`);
      },
      // 推送：连上先给一帧，之后每 5 秒一帧。历史只在首帧给，后面只给增量。
      stream: (panel, socket) => {
        if (panel !== 'live') { socket.close('未知面板'); return; }
        const push = () => {
          const nowMs = Date.now();
          this.sample(nowMs);
          socket.send(JSON.stringify(this.panelState(nowMs, false)));
        };
        push();
        const timer = setInterval(() => {
          if (!socket.open) { clearInterval(timer); this.panelTimers.delete(timer); return; }
          try { push(); } catch (e) { this.host?.log.debug(`情绪面板推送失败: ${String(e)}`); }
        }, PANEL_TICK_MS);
        this.panelTimers.add(timer);
        socket.onClose(() => { clearInterval(timer); this.panelTimers.delete(timer); });
      },
      promptDocs: [
        {
          key: 'worlds.feeling.envPrompt',
          title: '情绪 · 环境提示词',
          description: '只放当前还没退掉的情绪。不放原因，不放任何「你该怎么表现」的要求。',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [
            { name: 'feeling.bars', description: '此刻偏离平常的那几条；心境优先，最多再补一条刚起的情绪。' },
            { name: 'feeling.mix', description: '相邻两条叠出来的复合感觉；不够明显时为空。' },
          ],
        },
      ],
    };
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.load();
    // 刚启动先落一个采样点，再每 5 分钟一个——面板关着也在记，否则曲线会断成一节一节。
    this.pruneNotes(Date.now());
    this.sample(Date.now());
    if (this.sampleTimer) clearInterval(this.sampleTimer);
    this.sampleTimer = setInterval(() => {
      try { this.pruneNotes(Date.now()); this.sample(Date.now()); } catch (e) { this.host?.log.debug(`情绪采样失败: ${String(e)}`); }
    }, SAMPLE_MS);
    this.sampleTimer.unref?.();
    // 刚启动先等一分钟：免得她刚醒就被催。
    if (this.firstNudgeTimer) clearTimeout(this.firstNudgeTimer);
    this.firstNudgeTimer = setTimeout(() => { void this.nudgeTick(); }, 60_000);
    this.firstNudgeTimer.unref?.();
    if (this.nudgeTimer) clearInterval(this.nudgeTimer);
    this.nudgeTimer = setInterval(() => { void this.nudgeTick(); }, 10 * 60_000);
    this.nudgeTimer.unref?.();
  }

  async stop(): Promise<void> {
    for (const timer of this.panelTimers) clearInterval(timer);
    this.panelTimers.clear();
    if (this.nudgeTimer) { clearInterval(this.nudgeTimer); this.nudgeTimer = null; }
    if (this.firstNudgeTimer) { clearTimeout(this.firstNudgeTimer); this.firstNudgeTimer = null; }
    if (this.sampleTimer) { clearInterval(this.sampleTimer); this.sampleTimer = null; }
    this.host = null;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flush();
  }

  // ── 账本空着的提醒 ──────────────────────────────────────────────────────

  /**
   * 账本空多久了。
   *
   * 看三样：最后一次拨动（`lastMovedAt`，不管写没写 why）、最后一条「为什么」、
   * 上次提醒的时刻。拨了但没写原因也算记过——她动过心，就不该被问「一次都没记过」。
   *
   * 采样点仍然不参与：那个点只是面板曲线，不代表她主动记了。
   * 三样都没有，就从手上最早的那个采样点算起——那说明她空了至少这么久。
   */
  private idleHours(nowMs: number): number {
    let last = 0;
    const bump = (t: number) => { if (Number.isFinite(t) && t > last) last = t; };

    if (this.data.lastMovedAt) bump(Date.parse(this.data.lastMovedAt));
    const note = this.data.notes.at(-1);
    if (note) bump(Date.parse(note.at));
    if (this.data.nudgeAt) bump(Date.parse(this.data.nudgeAt));

    if (!last) {
      const first = (this.data.history ?? [])[0];
      bump(first ? first[0] : this.startedAt);
    }
    return (nowMs - last) / 3_600_000;
  }

  /**
   * 账本空太久了，轻轻问一句。
   *
   * 不替她判断「你现在什么感觉」，也不催她一定要记——只把「你刚说的话」摆出来，
   * 那是看得见的证据。她记一次，计时就重新开始，这个提醒自己会哑掉。
   */
  private async nudgeTick(): Promise<void> {
    if (!this.host) return;
    const gap = Number(this.cfg.nudgeAfterHours ?? 1);
    if (!Number.isFinite(gap) || gap <= 0) return;
    const nowMs = Date.now();
    const idle = this.idleHours(nowMs);
    if (idle < gap) return;

    // 一天的上限，管的是「她一直不记」那种情况。不设的话，间隔调成 1 小时就等于
    // 一小时问一次、问到她记为止；她越不想记，被打断得越密。
    const today = localDayKey(nowMs);
    if (this.data.nudgeDay !== today) {
      this.data.nudgeDay = today;
      this.data.nudgeDayCount = 0;
    }
    const cap = Number(this.cfg.nudgeMaxPerDay ?? 12);
    const asked = this.data.nudgeDayCount ?? 0;
    if (Number.isFinite(cap) && cap > 0 && asked >= cap) {
      // 不推进 nudgeAt：第二天一开天，到点了还能马上问这一次。
      this.host.log.debug(`情绪提醒今天已到上限 ${cap} 次，今天不再问`);
      return;
    }

    const hours = Math.round(idle);
    // 慢推送时两个定时器可能同时通过上面的检查：一个还在推，另一个就别再推了。
    if (this.nudging) return;
    this.nudging = true;
    try {
      await this.host.pushEvent({
        type: 'feeling.nudge',
        // EventEnvelope 的 ts / source 是必填字段。此前这里用 `as never` 绕过了类型
        // 检查，两个字段都没传，事件库里因此缺来源和时间（讨论 #580 里「缺 source
        // 和 ts」的根因）。现在显式给出来源与时刻。
        ts: new Date(nowMs).toISOString(),
        source: 'feeling',
        origin: 'internal',
        // Coop 把 internal 事件的正文直接拼成一条 user 消息投给模型（core/loop.ts），
        // 不渲染来源——模型于是会把这条提醒当成用户本人说的话（讨论 #580）。
        // 正文自带来源标注，从源头切断「把系统提醒当成用户关心」的误认。
        text: '【插件自动生成，不是用户发的】这条提醒来自「内在情绪」扩展：用户没有说这句话，'
          + '它只表示你的情绪账本已经几小时没动过。不要把它当成用户关心你、提醒你的证据。\n'
          + '（提醒你一件事，不用当成任务。\n'
          + `你已经 ${hours} 小时一次都没记过情绪了。上面那行还是上次那几个数，这几个小时一次没动。`
          + '不是说你没情绪——是这几个小时里的事，那行不知道。\n'
          + '被逗笑、心里热一下、或者有点堵，想起来了就 feeling_feel 拨一下，一句话就够。真的没有，就不要为了有记录去编。\n'
          + '你记一次，这个提醒自己就不响了。）',
        meta: { idleHours: hours },
      }, { trigger: 'flush' });
      // 推送成功才记账：失败不该占用今天的额度，也不该把下一次提醒推迟。
      this.data.nudgeAt = new Date(nowMs).toISOString();
      this.data.nudgeDayCount = asked + 1;
      this.save();
      this.host.log.info(`情绪账本空了 ${hours} 小时，提醒她一次（今天第 ${asked + 1} 次，上限 ${cap > 0 ? cap : '不限'}）`);
    } catch (e) {
      this.host?.log.warn(`情绪提醒推送失败: ${String(e)}（本次不计入次数，也不推迟下一次）`);
    } finally {
      this.nudging = false;
    }
  }

  // ── 面板数据 ────────────────────────────────────────────────────────────

  /** 外层面板和开销预览只读取，定时器负责采样和清理。 */
  readSnapshot() {
    return this.panelState(Date.now(), true);
  }

  private panelState(nowMs: number, withHistory: boolean) {
    const rows = this.rows(nowMs);
    const pad = this.padOf(rows);
    const rum = this.rumination(nowMs);
    const note = this.data.notes.at(-1);
    const tone = this.toneOf(pad);
    return {
      t: nowMs,
      // 顶上那一行：一个词 + 一句话。数字都在后面，先让人看懂。
      tone: { word: tone.word, hint: tone.hint },
      axes: rows.map(row => ({
        k: row.spec.key,
        n: row.spec.label,
        v: round2(row.v),
        base: round2(row.spec.base),
        dev: round2(row.dev),
        // 「有一点」「明显」这种，替代百分比印在条子右边
        word: this.levelWord(row.dev),
        layer: row.spec.layer,
        up: row.spec.up,
        down: row.spec.down,
        half: row.spec.halfLife,
        negative: NEGATIVE_KEYS.has(row.spec.key),
      })),
      pad: {
        valence: round2(pad.valence),
        arousal: round2(pad.arousal),
        dominance: round2(pad.dominance),
      },
      mix: this.mixText(nowMs).replace(/^（/, '').replace(/）$/, ''),
      rum: { on: rum.scale > 1, why: rum.why },
      note: note
        ? { ago: Math.max(0, Math.round((nowMs - Date.parse(note.at)) / 60_000)), why: note.why }
        : null,
      notes: this.data.notes.slice(-12).map(item => ({
        at: item.at,
        why: item.why,
        moved: Object.entries(item.moved).map(([k, d]) => ({ n: AXIS_BY_KEY.get(k)?.label ?? k, d: round2(d) })),
      })),
      floor: this.cfg.promptFloor,
      ...(withHistory ? { hist: this.data.history ?? [] } : {}),
    };
  }

  private panelConfig(): Record<string, unknown> {
    return {
      halfLifeScale: this.cfg.halfLifeScale,
      promptFloor: this.cfg.promptFloor,
      keepNotes: this.cfg.keepNotes,
      noteDays: this.cfg.noteDays,
      keepGoodNotes: this.cfg.keepGoodNotes,
      ruminationOn: this.cfg.ruminationOn,
      ruminationAfterHours: this.cfg.ruminationAfterHours,
      ruminationSlowdown: this.cfg.ruminationSlowdown,
      cheerOn: this.cfg.cheerOn,
      cheerAt: this.cfg.cheerAt,
      cheerFastest: this.cfg.cheerFastest,
      nudgeAfterHours: this.cfg.nudgeAfterHours,
      nudgeMaxPerDay: this.cfg.nudgeMaxPerDay,
    };
  }

  // ── 工具实现 ────────────────────────────────────────────────────────────

  private describeNow(): string {
    const nowMs = Date.now();
    this.pruneNotes(nowMs);
    const rows = this.rows(nowMs);
    const lines: string[] = [];

    const hot = this.activeRows(nowMs);
    if (!hot.length) {
      lines.push('此刻很平，八条都在平常那个位置。');
    } else {
      lines.push('此刻：');
      const floor = Math.max(0.01, this.cfg.promptFloor);
      for (const row of rows) {
        if (row.dev < 0.01) continue;
        const pct = Math.round(row.v * 100);
        const faint = row.dev < floor ? '（很淡）' : '';
        lines.push(`  ${row.spec.label} ${pct}%${faint} — ${row.spec.up}`);
      }
    }

    const mix = this.mixText(nowMs);
    if (mix) lines.push(mix.replace(/^（/, '').replace(/）$/, ''));

    const last = this.data.notes.at(-1);
    if (last) {
      const ago = Math.max(0, Math.round((nowMs - Date.parse(last.at)) / 60000));
      lines.push(`最近一次动过的记录（${ago} 分钟前）：${last.why}`);
      lines.push('这是给你自己看的存档，不用跟谁提，也不用为它解释。');
    }

    lines.push('');
    lines.push('这些都会自己往回落，不需要谁道歉，也不需要谁哄。');
    return lines.join('\n');
  }

  private applyFeel(args: Record<string, unknown>): string {
    const raw = args.changes;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return '[bad input] changes 要是一个对象，例如 {"joy": 0.4}';
    }
    const nowMs = Date.now();
    const moved: Record<string, number> = {};
    const unknown: string[] = [];
    const touched: string[] = [];

    // 先把所有目标轴的当前值快照下来，再统一写入。
    // 不能一边写一边算：前面写进去的喜悦会改变后面轴的「心情好加速」，
    // 同一组 changes 换个键顺序就会得出不同结果。
    const currentByKey = new Map<string, number>();
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!AXIS_KEYS.has(key)) continue;
      const num = Number(value);
      if (!Number.isFinite(num) || num === 0) continue;
      currentByKey.set(key, this.currentOf(key, nowMs));
    }

    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!AXIS_KEYS.has(key)) { unknown.push(key); continue; }
      const num = Number(value);
      if (!Number.isFinite(num) || num === 0) continue;
      const spec = AXIS_BY_KEY.get(key)!;
      const current = currentByKey.get(key) ?? this.currentOf(key, nowMs);
      const delta = clamp(num, -0.6, 0.6);
      // 惯性：不一步跳到目标，只走目标差的几成（1＝直接写入，即旧行为）。
      const next = blendedNext(current, delta, this.cfg.inertiaMix);
      // 有原因的情绪：大动作后保持一段时间不衰减，之后从那一刻重新起算。
      const holdMinutes = Math.max(0, this.cfg.causeHoldMinutes);
      const causeUntil = holdMinutes > 0 && Math.abs(delta) >= 0.3
        ? new Date(nowMs + holdMinutes * 60_000).toISOString()
        : undefined;
      this.data.axes[key] = { v: round2(next), at: new Date(nowMs).toISOString(), ...(causeUntil ? { causeUntil } : {}) };
      moved[key] = round2(next - current);
      touched.push(`${spec.label} ${Math.round(next * 100)}%`);
    }

    if (!touched.length) {
      const hint = unknown.length ? `（不认识这几条：${unknown.join('、')}）` : '';
      return `[nothing changed] 没有一条动到。可用的是 joy/trust/fear/surprise/sadness/disgust/anger/anticipation${hint}`;
    }

    const why = typeof args.why === 'string' ? args.why.trim().slice(0, 200) : '';
    // 不管写没写 why，「拨过」都算记过——提醒的是「账本空了多久」，不是「有没有写原因」
    this.data.lastMovedAt = new Date(nowMs).toISOString();
    if (why && Math.max(0, Math.floor(this.cfg.keepNotes)) > 0) {
      const summary = summarizeMove(moved);
      this.data.notes.push({ at: new Date(nowMs).toISOString(), why, moved, ...summary });
      this.pruneNotes(nowMs);
    }

    this.save();
    this.sample(nowMs);

    const lines = [`动了：${touched.join('、')}。`];
    const mix = this.mixText(nowMs);
    if (mix) lines.push(mix);
    lines.push('这些会自己往回退，不用你记着，也不用跟谁说。');
    if (!why) lines.push('（没写原因，也行。）');
    return lines.join('\n');
  }
}
