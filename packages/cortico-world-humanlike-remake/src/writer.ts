/**
 * 写权（writer）：判定、文案与面板映射的唯一来源。
 *
 * 判据只有一条：部署配置 <botDir>/config.json 里旧世界（worlds.humanlike）的启用位。
 * 三态，而不是一个布尔：
 * - enabled：旧世界明确启用 → 重制版必须让位。
 * - disabled：没有 worlds 段、没有 worlds.humanlike 段，或 enabled 明确为 false → 重制版可写。
 * - unknown：配置缺失/不可解析、worlds 或 worlds.humanlike 不是对象、enabled 缺失或不是布尔
 *   → 读不到就 fail-closed：既不写，也不注入，也不推事件。
 *
 * 这是对契约「字段缺失一律 fail-closed」的解释：worlds 段或 worlds.humanlike 段缺失表示
 * 旧世界根本没被配置过，不能是「启用」；而段存在却形状不对、或 enabled 字段本身缺失/形状
 * 不对时，我们无从判断，只能按 unknown 拒绝。
 *
 * 单写者规则是单向的：旧世界不受重制版控制。重制版是唯一能被规则拒绝的一方
 * （旧世界先启用），或者在运行中检测到旧世界被启用后转只读；不写成「后启用者一律被拒」。
 */
import { join } from 'node:path';
import type { WorldLamp } from 'cortico/core/types.ts';
import { readJsonFile } from './io.ts';
import { isRecord } from './util.ts';

/** 旧世界（单体人味）的 World id；它的启用位是写权的唯一判据。 */
export const LEGACY_WORLD_ID = 'humanlike';

/** 旧世界启用位的三态。 */
export type LegacyGate =
  | { readonly state: 'enabled' | 'disabled' }
  | { readonly state: 'unknown'; readonly reason: string };

/**
 * 复读发生的阶段。生产读取器忽略它；测试注入的读取器按阶段模拟
 * 「检查通过之后、提交之前」的启用位切换，不数第几次调用。
 */
export type WritePhase =
  | 'start'
  | 'refresh'
  | 'entry'
  | 'before-implementation'
  // 实现写自己的模块状态：与回执同属副作用，写前复读写权。
  | 'implementation-write'
  // 执行前先落「执行中」回执：之后崩溃/超时/失去写权都还能判「结果未知」，不重发副作用。
  | 'before-running-receipt'
  // 实现返回后落最终回执（成功/确定失败/结果未知）之前的最后一次复读。
  | 'before-final-receipt'
  | 'note'
  | 'ledger'
  | 'pending'
  | 'proactive'
  | 'panel'
  // 常驻实例计时器（#124）：后台触发与计时器台账写入。
  | 'resident'
  // [WL-GUARD] canary 计数落盘。
  | 'guard';

/** 写点复读发现写权已不在本世界：不写，且不得重试。 */
export class WriteBlocked extends Error {
  constructor(what: string, reason: string) {
    super(`${what}前复读写权：${reason}`);
    this.name = 'WriteBlocked';
  }
}

/** 旧世界启用位读取器；第二个参数只给测试注入的读取器用。 */
export type ReadLegacyGate = (botDir: string, phase: WritePhase) => LegacyGate;

export function readLegacyEnableGate(botDir: string): LegacyGate {
  const path = join(botDir, 'config.json');
  const read = readJsonFile(path);
  if (!read.ok) {
    return { state: 'unknown', reason: `读不到旧世界启用位（${path}）：${read.reason}` };
  }
  if (!isRecord(read.value)) {
    return { state: 'unknown', reason: `${path} 不是对象，读不到 worlds 段` };
  }

  const worlds = read.value['worlds'];
  if (worlds === undefined) return { state: 'disabled' };
  if (!isRecord(worlds)) {
    return {
      state: 'unknown',
      reason: `${path} 的 worlds 不是对象，读不到 ${LEGACY_WORLD_ID} 的 enabled`,
    };
  }

  const legacy = worlds[LEGACY_WORLD_ID];
  if (legacy === undefined) return { state: 'disabled' };
  if (!isRecord(legacy)) {
    return { state: 'unknown', reason: `${path} 的 worlds.${LEGACY_WORLD_ID} 不是对象，读不到 enabled` };
  }

  const enabled = legacy['enabled'];
  if (typeof enabled !== 'boolean') {
    return { state: 'unknown', reason: `${path} 的 worlds.${LEGACY_WORLD_ID}.enabled 缺失或不是布尔值` };
  }
  return { state: enabled ? 'enabled' : 'disabled' };
}

/** 当前写权的持有者：旧世界、重制版，或读不到时的未知。 */
export type WriteHolder = 'legacy' | 'remake' | 'unknown';

/**
 * 一次写权判定的结果。preflight、start、每个写点前的复读、工具拒绝与面板
 * 共用这一份形状，不各判一套。
 */
export interface WriterGate {
  readonly state: 'writable' | 'blocked';
  readonly holder: WriteHolder;
  /** blocked 时给人看的原因（当前持有者 + 切换方式）；writable 时为 undefined。 */
  readonly reason?: string;
}

/** 持有者文案的唯一映射：灯、徽标、日志、拒绝文案都从这里取。 */
const HOLDER_TEXT: Readonly<Record<WriteHolder, string>> = {
  legacy: '旧世界',
  remake: '重制版',
  unknown: '未知',
};

export const holderText = (holder: WriteHolder): string => HOLDER_TEXT[holder];

/** 旧世界持有写权时的统一文案：说明持有者与切换方式，不说「后启用者一律被拒」。 */
export const LEGACY_HOLD_REASON = `旧世界人味正在运行（worlds.${LEGACY_WORLD_ID}.enabled=true），当前写权由旧世界持有，重制版只读。切换方式：先停用旧世界，再启用或重启重制版；重制版无权停用旧世界。`;

/** 读不到启用位时的统一文案：解释为什么宁可不写。 */
function unknownWriteReason(reason: string): string {
  return `${reason}，无法确认当前写权持有者。重制版不写（契约 fail-closed）：读不到就不写，避免两个世界同时改坏同一份数据；修好 config.json 后重启本世界。`;
}

/** 启用位三态 → 写权判定。只有 disabled 可写；enabled 与 unknown 都拒绝。 */
export function writerGateOf(gate: LegacyGate): WriterGate {
  if (gate.state === 'enabled') return { state: 'blocked', holder: 'legacy', reason: LEGACY_HOLD_REASON };
  if (gate.state === 'unknown') {
    return { state: 'blocked', holder: 'unknown', reason: unknownWriteReason(gate.reason) };
  }
  return { state: 'writable', holder: 'remake' };
}

/** 写权在界面上的一份视图：持有者文案、灯状态、徽标与悬停说明。 */
interface WriterView {
  readonly holder: string;
  readonly lampState: WorldLamp['state'];
  readonly badgeTone: 'on' | 'off';
  readonly hint: string;
}

/** 面板映射的唯一分支：其它展示函数只消费这份视图，不再各判一次三态。 */
function writerView(gate: WriterGate): WriterView {
  const holder = holderText(gate.holder);
  if (gate.state === 'writable') {
    return {
      holder,
      lampState: 'online',
      badgeTone: 'on',
      hint:
        `当前持有者：${holder}。切换方式：先停用重制版，再启用旧世界（worlds.${LEGACY_WORLD_ID}）；` +
        `旧世界一旦启用，重制版在下一轮复查后转只读。判据是 worlds.${LEGACY_WORLD_ID}.enabled：段缺失按未配置，文件坏或值不是布尔按未知并拒绝写。`,
    };
  }
  return {
    holder,
    lampState: gate.holder === 'unknown' ? 'error' : 'offline',
    badgeTone: 'off',
    hint: `当前持有者：${holder}。${gate.reason ?? '写权不在本世界（没有原因说明）'}`,
  };
}

/** 写权状态灯：持有者、切换方式，以及只读/未知时的原因。 */
export function writerLamp(gate: WriterGate): WorldLamp {
  const view = writerView(gate);
  return { label: '写权', state: view.lampState, hint: view.hint };
}

/** 写权徽标：一眼看到重制版/旧世界/未知，原因在状态灯的悬停说明里。 */
export function writerBadge(gate: WriterGate): { label: string; value: string; tone: 'on' | 'off' } {
  const view = writerView(gate);
  return { label: '写权', value: view.holder, tone: view.badgeTone };
}

/**
 * 副作用已发生或可能已发生、结果却没落账时的统一文案。
 * 同一 operationId 的重试会被回执里的「结果未知」挡住，只回这条提示，不再执行副作用。
 */
export function unknownResultText(reason: string): string {
  return `工具已执行或可能已执行，但${reason}。本次结果未知：不回滚、不重试；同一 operationId 只会返回这条记录，请先人工核对（面板「回执」可按 operationId 查看）。`;
}

/**
 * 调用在开始前就已被中止（宿主超时、关机、换代）：确定没有副作用，
 * 可以换一个新的 operationId 重试。与「结果未知、不可重试」分开。
 */
export const ABORTED_BEFORE_TEXT =
  '调用已中止，尚未开始执行，没有产生副作用。可换一个新的 operationId 重试。';
