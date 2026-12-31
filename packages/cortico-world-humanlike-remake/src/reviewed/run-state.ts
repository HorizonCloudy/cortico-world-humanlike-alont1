/**
 * 受控状态替换（runState）与 context.data 回传的壳侧校验（#123）。
 *
 * 边界：
 * - 包代码只能看到并深冻结快照；它返回的任何建议都是「不可信输入」，提交前由壳逐项复核。
 * - 先全量解析与预检（形状、权限、写权、范围、值类型、版本、条数字节上限），再落盘；
 *   启动后的任何拒绝 / 冲突 / 写失败统一抛 IndeterminateExecutionError（结果未知，不重试）。
 */
import {
  SDK_DATA_LIMITS,
  coerceStateValue,
  type RunStateBinding,
  type StateDeclaration,
} from 'humanlike-playbook-schema';
import type { DeclarativeStateStore } from '../declarative-state.ts';
import {
  isPlainJsonValue,
  keyProblem,
  type DataOp,
} from './data-space.ts';

export type RunStateSnapshot =
  | {
      readonly ok: true;
      readonly declaration: StateDeclaration;
      readonly value: unknown;
      /** 存档版本（at）；未建档时为 undefined。 */
      readonly version?: number;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * 读 runState 绑定状态的当前值（启动包代码前调用）：
 * - 缺作用域轴、墓碑压制、存档损坏/签名不符、已存但当前范围不可见：拒绝启动（不把读失败当初值）；
 * - 合法范围内首次未建档：给声明默认值（不落盘），版本记 undefined。
 */
export function readRunStateSnapshot(
  store: DeclarativeStateStore,
  runState: RunStateBinding,
): RunStateSnapshot {
  let declaration: StateDeclaration;
  try {
    declaration = store.declarationOf(runState.name);
  } catch (error) {
    return { ok: false, reason: `runState 状态声明不存在：${messageOf(error)}` };
  }
  const derived = store.derive(declaration);
  if (derived.missing.length > 0) {
    return {
      ok: false,
      reason: `runState 范围不符：状态 ${runState.name} 缺少作用域轴（${derived.missing.join('、')}），不在当前谈话面读写`,
    };
  }

  let archive: ReturnType<DeclarativeStateStore['readArchive']>;
  try {
    archive = store.readArchive(declaration);
  } catch (error) {
    return { ok: false, reason: `runState 状态读取失败（存档不可用，不拿默认值当初值）：${messageOf(error)}` };
  }

  if (archive.kind === 'missing') {
    if (archive.reason !== undefined) {
      return { ok: false, reason: `runState 状态不可读（墓碑或范围抑制）：${archive.reason}` };
    }
    return { ok: true, declaration, value: declaration.default };
  }
  if (!archive.visible) {
    return { ok: false, reason: `runState 状态当前范围不可见：${archive.reason ?? '不可见'}` };
  }
  const coerced = coerceStateValue(declaration, archive.value);
  if (!coerced.ok) {
    return { ok: false, reason: `runState 存档值不符合声明类型（不当初值用）：${coerced.reason}` };
  }
  return { ok: true, declaration, value: coerced.value, version: archive.at };
}

export type RunStateProposal =
  | { readonly ok: true; readonly kind: 'keep'; readonly text?: string }
  | { readonly ok: true; readonly kind: 'replace'; readonly value: boolean | string | number }
  | { readonly ok: false; readonly reason: string };

const isScalar = (value: unknown): value is boolean | string | number =>
  typeof value === 'boolean' || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));

/**
 * 严格解析 run 返回值：只收 `{op:"keep", text?}` 或 `{op:"replace", value}`，拒绝任何未知键、
 * 缺键、字符串伪装 JSON 或非标量 value。解析不全就不合并半份。
 */
export function parseRunStateProposal(raw: unknown): RunStateProposal {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'runState 工具必须返回对象 {op:"keep", text?} 或 {op:"replace", value}，不能返回字符串或原始值' };
  }
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (record['op'] === 'keep') {
    const allowed = keys.every((key) => key === 'op' || key === 'text');
    if (!allowed || (Object.hasOwn(record, 'text') && typeof record['text'] !== 'string')) {
      return { ok: false, reason: `{op:"keep"} 只能带可选字符串 text，收到键：${keys.join('、')}` };
    }
    return {
      ok: true,
      kind: 'keep',
      ...(typeof record['text'] === 'string' ? { text: record['text'] } : {}),
    };
  }
  if (record['op'] === 'replace') {
    if (keys.length !== 2 || !keys.includes('op') || !keys.includes('value')) {
      return { ok: false, reason: `{op:"replace"} 只允许 op 与 value 两个键（不能含 text 或额外字段），收到：${keys.join('、')}` };
    }
    const value = record['value'];
    if (!isScalar(value)) {
      return { ok: false, reason: 'replace 的 value 必须是标量（布尔、有限数字或字符串），不能是对象/数组/null' };
    }
    if (typeof value === 'string' && Buffer.byteLength(value, 'utf8') > SDK_DATA_LIMITS.maxValueBytes) {
      return { ok: false, reason: `replace 的字符串 value 超过 ${SDK_DATA_LIMITS.maxValueBytes} 字节上限` };
    }
    return { ok: true, kind: 'replace', value };
  }
  return { ok: false, reason: `未知或缺失的 op：${JSON.stringify(record['op'])}（只接受 keep 或 replace）` };
}

export type ParsedDataOps = { readonly ok: true; readonly ops: DataOp[] } | { readonly ok: false; readonly reason: string };

/** 严格解析沙箱回传的 dataOps 暂存日志：只接受 set / delete 两种封闭形状与纯 JSON 值。 */
export function parseDataOps(raw: unknown): ParsedDataOps {
  if (raw === undefined) return { ok: true, ops: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: 'dataOps 必须是数组' };
  if (raw.length > SDK_DATA_LIMITS.maxOpsPerRun) {
    return { ok: false, reason: `dataOps 操作数超过 ${SDK_DATA_LIMITS.maxOpsPerRun} 上限` };
  }
  const ops: DataOp[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, reason: 'dataOps 元素必须是对象' };
    }
    const keys = Object.keys(item).sort();
    if (item['op'] === 'set') {
      if (keys.join(',') !== 'key,op,value' || keyProblem(item['key']) !== undefined) {
        return { ok: false, reason: 'data.set 暂存项形状非法（只允许 key / op / value）' };
      }
      const value = item['value'];
      if (typeof value !== 'string' && !isPlainJsonValue(value)) {
        return { ok: false, reason: 'data.set 暂存值不是文本或纯 JSON' };
      }
      ops.push({ op: 'set', key: item['key'] as string, value });
    } else if (item['op'] === 'delete') {
      if (keys.join(',') !== 'key,op' || keyProblem(item['key']) !== undefined) {
        return { ok: false, reason: 'data.delete 暂存项形状非法（只允许 key / op）' };
      }
      ops.push({ op: 'delete', key: item['key'] as string });
    } else {
      return { ok: false, reason: `未知 data 暂存操作：${String(item['op'])}` };
    }
  }
  return { ok: true, ops };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
