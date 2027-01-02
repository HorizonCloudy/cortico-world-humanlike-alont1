/**
 * 常驻实例的持久台账（#124 / #75 §3）：常驻模式记录与壳管理的常驻计时器。
 *
 * - 按「包 id + 内容哈希 + 模块 id」记录：换包或包内容一变，旧记录与旧计时器作废（换包即销毁）。
 * - 计时器由壳持久化、可跨重启；文件由 RecordIntegrity 签名，签名不符或结构损坏时按空表
 *   （fail-closed：不恢复不可信的计划，也不阻止启动）。
 * - 不存提示词、返回值或凭据；只记 id、周期与下次触发时间。
 */
import { join } from 'node:path';
import {
  RESIDENT_TIMER_LIMITS,
  type ResidentModuleRecord,
  type ResidentTimerRecord,
} from 'humanlike-playbook-schema';
import { DATA_NAMESPACE } from './identity.ts';
import { readJsonObject, writeJsonFile } from './io.ts';
import type { RecordIntegrity } from './integrity.ts';
import { isRecord } from './util.ts';

const RESIDENT_FILE = 'resident-timers.json';

interface PackResidentRecord {
  readonly hash: string;
  readonly modules: Record<string, ResidentModuleRecord>;
}

interface ResidentBook {
  readonly packs: Record<string, PackResidentRecord>;
}

function normalizeTimer(raw: unknown): ResidentTimerRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const id = raw['id'];
  const everyMs = raw['everyMs'];
  const nextAt = raw['nextAt'];
  if (typeof id !== 'string' || id === '') return undefined;
  if (typeof everyMs !== 'number' || !Number.isSafeInteger(everyMs) || everyMs < RESIDENT_TIMER_LIMITS.minIntervalMs) {
    return undefined;
  }
  if (typeof nextAt !== 'number' || !Number.isFinite(nextAt) || nextAt < 0) return undefined;
  return { id, everyMs, nextAt };
}

function normalizeModule(raw: unknown): ResidentModuleRecord | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw['mode'] !== 'resident') return undefined;
  const rawTimers = raw['timers'];
  const timers: ResidentTimerRecord[] = [];
  if (Array.isArray(rawTimers)) {
    for (const item of rawTimers) {
      const timer = normalizeTimer(item);
      if (timer !== undefined && !timers.some((existing) => existing.id === timer.id)) timers.push(timer);
    }
  }
  return { mode: 'resident', timers };
}

function normalizeBook(raw: Record<string, unknown>): ResidentBook {
  const packsRaw = raw['packs'];
  if (!isRecord(packsRaw)) return { packs: {} };
  const packs: Record<string, PackResidentRecord> = {};
  for (const [packId, packRaw] of Object.entries(packsRaw)) {
    if (!isRecord(packRaw)) continue;
    const hash = packRaw['hash'];
    if (typeof hash !== 'string' || hash === '') continue;
    const modulesRaw = packRaw['modules'];
    if (!isRecord(modulesRaw)) continue;
    const modules: Record<string, ResidentModuleRecord> = {};
    for (const [moduleId, moduleRaw] of Object.entries(modulesRaw)) {
      const record = normalizeModule(moduleRaw);
      if (record !== undefined) modules[moduleId] = record;
    }
    packs[packId] = { hash, modules };
  }
  return { packs };
}

export class ResidentStore {
  readonly path: string;
  private readonly integrity: RecordIntegrity | undefined;
  private readonly writeGuard: (() => string | undefined) | undefined;

  constructor(
    dataDir: string,
    options: { readonly integrity?: RecordIntegrity; readonly writeGuard?: () => string | undefined } = {},
  ) {
    this.path = join(dataDir, DATA_NAMESPACE, RESIDENT_FILE);
    this.integrity = options.integrity;
    this.writeGuard = options.writeGuard;
  }

  read(): ResidentBook {
    const raw = readJsonObject(this.path);
    if (raw === undefined) return { packs: {} };
    // 配了签名密钥时只认验签通过的台账；缺签名与签名不符都按空表（不复述不可信的计划）。
    if (this.integrity !== undefined && this.integrity.verify(raw) !== 'ok') return { packs: {} };
    if (raw['version'] !== 1) return { packs: {} };
    return normalizeBook(raw);
  }

  private write(book: ResidentBook): void {
    const blocked = this.writeGuard?.();
    if (blocked !== undefined) throw new Error(`常驻台账写入被拒：${blocked}`);
    const body = { version: 1 as const, packs: book.packs };
    writeJsonFile(
      this.path,
      this.integrity === undefined
        ? body
        : this.integrity.sign(body as unknown as Record<string, unknown>),
    );
  }

  private packOf(book: ResidentBook, packId: string, hash: string): PackResidentRecord {
    const existing = Object.hasOwn(book.packs, packId) ? book.packs[packId] : undefined;
    if (existing !== undefined && existing.hash === hash) return existing;
    // 包 id 相同但内容变了：旧记录整体作废。
    return { hash, modules: {} };
  }

  /** 该模块在当前内容哈希下是否有常驻记录。 */
  isResident(packId: string, hash: string, moduleId: string): boolean {
    const book = this.read();
    const pack = Object.hasOwn(book.packs, packId) ? book.packs[packId] : undefined;
    if (pack === undefined || pack.hash !== hash) return false;
    return Object.hasOwn(pack.modules, moduleId);
  }

  listTimers(packId: string, hash: string, moduleId: string): ResidentTimerRecord[] {
    const book = this.read();
    const pack = Object.hasOwn(book.packs, packId) ? book.packs[packId] : undefined;
    if (pack === undefined || pack.hash !== hash) return [];
    const module = Object.hasOwn(pack.modules, moduleId) ? pack.modules[moduleId] : undefined;
    return [...(module?.timers ?? [])];
  }

  /** 登记常驻模式（不附带计时器）；已有记录时保持其计时器不变。 */
  markResident(packId: string, hash: string, moduleId: string): void {
    const book = this.read();
    const pack = this.packOf(book, packId, hash);
    const prev = Object.hasOwn(pack.modules, moduleId) ? pack.modules[moduleId] : undefined;
    const modules = { ...pack.modules, [moduleId]: prev ?? { mode: 'resident' as const, timers: [] } };
    this.write({ packs: { ...book.packs, [packId]: { hash, modules } } });
  }

  /** 登记或更新周期计时器；新 id 超过每模块上限时拒绝。 */
  setTimer(
    packId: string,
    hash: string,
    moduleId: string,
    id: string,
    everyMs: number,
    nowMs: number,
  ): ResidentTimerRecord {
    const book = this.read();
    const pack = this.packOf(book, packId, hash);
    const prev = Object.hasOwn(pack.modules, moduleId) ? pack.modules[moduleId] : undefined;
    const timers = prev === undefined ? [] : [...prev.timers];
    const index = timers.findIndex((timer) => timer.id === id);
    const next: ResidentTimerRecord = { id, everyMs, nextAt: nowMs + everyMs };
    if (index < 0 && timers.length >= RESIDENT_TIMER_LIMITS.maxTimersPerModule) {
      throw new Error(`常驻计时器数量超过上限（每模块最多 ${RESIDENT_TIMER_LIMITS.maxTimersPerModule} 个）`);
    }
    if (index < 0) timers.push(next);
    else timers[index] = next;
    const modules = { ...pack.modules, [moduleId]: { mode: 'resident' as const, timers } };
    this.write({ packs: { ...book.packs, [packId]: { hash, modules } } });
    return next;
  }

  /** 取消一个计时器；返回是否存在。 */
  cancelTimer(packId: string, hash: string, moduleId: string, id: string): boolean {
    const book = this.read();
    const pack = Object.hasOwn(book.packs, packId) ? book.packs[packId] : undefined;
    if (pack === undefined || pack.hash !== hash) return false;
    const prev = Object.hasOwn(pack.modules, moduleId) ? pack.modules[moduleId] : undefined;
    if (prev === undefined) return false;
    const timers = prev.timers.filter((timer) => timer.id !== id);
    if (timers.length === prev.timers.length) return false;
    const modules = { ...pack.modules, [moduleId]: { mode: 'resident' as const, timers } };
    this.write({ packs: { ...book.packs, [packId]: { hash, modules } } });
    return true;
  }

  /** 更新下一次触发时间（计时器已被取消则不动）。 */
  advanceTimer(packId: string, hash: string, moduleId: string, id: string, nextAt: number): void {
    const book = this.read();
    const pack = Object.hasOwn(book.packs, packId) ? book.packs[packId] : undefined;
    if (pack === undefined || pack.hash !== hash) return;
    const prev = Object.hasOwn(pack.modules, moduleId) ? pack.modules[moduleId] : undefined;
    if (prev === undefined) return;
    const timers = prev.timers.map((timer) => (timer.id === id ? { ...timer, nextAt } : timer));
    const modules = { ...pack.modules, [moduleId]: { mode: 'resident' as const, timers } };
    this.write({ packs: { ...book.packs, [packId]: { hash, modules } } });
  }

  /** 销毁一个模块的常驻记录与全部计时器（停用 / 崩溃 / 阻断）。 */
  clearModule(packId: string, hash: string, moduleId: string): void {
    const book = this.read();
    const pack = Object.hasOwn(book.packs, packId) ? book.packs[packId] : undefined;
    if (pack === undefined || pack.hash !== hash) return;
    if (!Object.hasOwn(pack.modules, moduleId)) return;
    const modules = { ...pack.modules };
    delete modules[moduleId];
    this.write({ packs: { ...book.packs, [packId]: { hash, modules } } });
  }

  /** 只保留当前包与当前内容哈希的记录：换包或内容变化时销毁其余全部常驻记录与计时器。 */
  retainOnly(packId: string, hash: string): void {
    const book = this.read();
    const keys = Object.keys(book.packs);
    const keep = Object.hasOwn(book.packs, packId) ? book.packs[packId] : undefined;
    if (keep !== undefined && keep.hash === hash) {
      if (keys.length === 1) return;
      this.write({ packs: { [packId]: keep } });
      return;
    }
    // 当前包没有匹配记录：其余包与旧哈希记录全部作废。
    if (keys.length > 0) this.write({ packs: {} });
  }

  /** 清空全部常驻记录与计时器（没有记录时不写盘）。 */
  clearAll(): void {
    const book = this.read();
    if (Object.keys(book.packs).length > 0) this.write({ packs: {} });
  }

  /**
   * 全量枚举（#159 P1-3 面板可见性）：所有包 / 模块的常驻计时器，
   * 供授权面板展示（id / 周期 / 下次到点）与一键清除。
   */
  snapshotTimers(): Array<{
    readonly packId: string;
    readonly moduleId: string;
    readonly timers: readonly ResidentTimerRecord[];
  }> {
    const book = this.read();
    const out: Array<{ packId: string; moduleId: string; timers: readonly ResidentTimerRecord[] }> = [];
    for (const [packId, pack] of Object.entries(book.packs)) {
      for (const [moduleId, module] of Object.entries(pack.modules)) {
        if (module.timers.length > 0) {
          out.push({ packId, moduleId, timers: [...module.timers] });
        }
      }
    }
    return out;
  }
}
