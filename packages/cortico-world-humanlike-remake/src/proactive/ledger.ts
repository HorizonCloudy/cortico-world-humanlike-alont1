/**
 * 主动联系台账：调度状态唯一的落盘入口。
 *
 * 读失败不缓存、不当空账本：文件修好后的下一次 load 立即恢复。
 * 缺文件才是空账本（第一次运行）。写用 io.writeJsonFile（临时文件 + rename），
 * 失败时原文件不变，调用方据此拒绝发送。
 */
import { readJsonFile, writeJsonFile } from '../io.ts';
import { integrityError, type RecordIntegrity } from '../integrity.ts';
import { isRecord } from '../util.ts';
import { emptyProactiveState, parseProactiveState, type ProactiveState } from './state.ts';

export type ProactiveLoad =
  | { readonly ok: true; readonly state: ProactiveState }
  | { readonly ok: false; readonly reason: string };

export interface ProactiveLedgerOptions {
  /** 记录完整性：给了就写签名，并在读取时核签。 */
  readonly integrity?: RecordIntegrity;
  /** 成功落盘后的通知（基线把 proactive.json 的新哈希记进去）。 */
  readonly onWrite?: () => void;
}

export class ProactiveLedger {
  /** 落盘路径；面板诊断与备份用。 */
  readonly path: string;
  private readonly integrity: RecordIntegrity | undefined;
  private readonly onWrite: (() => void) | undefined;

  constructor(path: string, options: ProactiveLedgerOptions = {}) {
    this.path = path;
    this.integrity = options.integrity;
    this.onWrite = options.onWrite;
  }

  load(): ProactiveLoad {
    const read = readJsonFile(this.path);
    if (!read.ok) {
      if (read.missing) return { ok: true, state: emptyProactiveState() };
      return { ok: false, reason: read.reason };
    }
    if (this.integrity !== undefined && isRecord(read.value)) {
      // 签名不符：整份台账不可信，按读失败处理（不发送、不登记）。
      if (this.integrity.verify(read.value) === 'invalid') {
        return {
          ok: false,
          reason: integrityError(
            '主动联系台账被改过（签名不符）',
            '恢复备份；核对待发意图后重建',
          ),
        };
      }
    }
    const parsed = parseProactiveState(read.value);
    return parsed.ok ? { ok: true, state: parsed.value } : parsed;
  }

  save(state: ProactiveState): void {
    writeJsonFile(
      this.path,
      this.integrity === undefined
        ? state
        : this.integrity.sign(state as unknown as Record<string, unknown>),
    );
    this.onWrite?.();
  }
}
