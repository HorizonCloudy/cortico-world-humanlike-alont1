/**
 * 主动联系台账：调度状态唯一的落盘入口。
 *
 * 读失败不缓存、不当空账本：文件修好后的下一次 load 立即恢复。
 * 缺文件才是空账本（第一次运行）。写用 io.writeJsonFile（临时文件 + rename），
 * 失败时原文件不变，调用方据此拒绝发送。
 */
import { readJsonFile, writeJsonFile } from '../io.ts';
import { emptyProactiveState, parseProactiveState, type ProactiveState } from './state.ts';

export type ProactiveLoad =
  | { readonly ok: true; readonly state: ProactiveState }
  | { readonly ok: false; readonly reason: string };

export class ProactiveLedger {
  /** 落盘路径；面板诊断与备份用。 */
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  load(): ProactiveLoad {
    const read = readJsonFile(this.path);
    if (!read.ok) {
      if (read.missing) return { ok: true, state: emptyProactiveState() };
      return { ok: false, reason: read.reason };
    }
    const parsed = parseProactiveState(read.value);
    return parsed.ok ? { ok: true, state: parsed.value } : parsed;
  }

  save(state: ProactiveState): void {
    writeJsonFile(this.path, state);
  }
}
