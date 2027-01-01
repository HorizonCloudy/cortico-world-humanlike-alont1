/**
 * 模型与联网能力的用户侧记录（#124 / #75 §2）。
 *
 * - CapabilityStore：能力允许表，按「包 id + 内容哈希」保存；默认全阻断，包内容一变旧允许作废。
 *   与隔离表同一套 RecordIntegrity 签名；文件坏掉或签名不符时当作没允许（fail-closed）。
 * - CapabilityUsageStore：本地能力用量台账（调用次数与字数），不记提示词与返回正文。
 *   不是安全台账：读不了时按空表记，写失败不影响工具结果。
 */
import { join } from 'node:path';
import {
  capabilitiesFor,
  parseCapabilityBook,
  recordCapabilities,
  type CapabilityBook,
  type CapabilityLookup,
} from 'humanlike-playbook-schema';
import { DATA_NAMESPACE } from './identity.ts';
import { readJsonObject, writeJsonFile } from './io.ts';
import type { RecordIntegrity } from './integrity.ts';
import { isRecord } from './util.ts';

const CAPABILITIES_FILE = 'capabilities.json';
const CAPABILITY_USAGE_FILE = 'capability-usage.json';

export interface CapabilityStoreOptions {
  /** 记录完整性：给了就写签名，并在读取时核签。 */
  readonly integrity?: RecordIntegrity;
  /** 成功落盘后的通知（基线把 capabilities.json 的新哈希记进去）。 */
  readonly onWrite?: () => void;
}

/** 能力允许表：默认阻断；仅在用户显式允许且包内容哈希未变时放行。 */
export class CapabilityStore {
  readonly path: string;
  private readonly integrity: RecordIntegrity | undefined;
  private readonly onWrite: (() => void) | undefined;

  constructor(dataDir: string, options: CapabilityStoreOptions = {}) {
    this.path = join(dataDir, DATA_NAMESPACE, CAPABILITIES_FILE);
    this.integrity = options.integrity;
    this.onWrite = options.onWrite;
  }

  book(): CapabilityBook {
    const raw = readJsonObject(this.path);
    if (raw === undefined) return {};
    // 配了签名密钥时只认验签通过的记录：缺签名（missing）与签名不符（invalid）都当作没允许过。
    if (this.integrity !== undefined && this.integrity.verify(raw) !== 'ok') return {};
    // 包允许表放在 packs 信封里：顶层 mac 属于签名元数据，不能让包 id 叫 mac 时互相覆盖。
    const packs = raw['packs'];
    if (!isRecord(packs)) return {};
    return parseCapabilityBook(packs);
  }

  lookup(packId: string, hash: string): CapabilityLookup {
    return capabilitiesFor(this.book(), packId, hash);
  }

  /** 记下允许（未给的开关沿用同哈希旧值，否则 false）；返回新表。 */
  choose(
    packId: string,
    hash: string,
    allow: { readonly network?: boolean; readonly model?: boolean },
  ): CapabilityBook {
    const next = recordCapabilities(this.book(), packId, hash, allow);
    const body = { version: 1, packs: next };
    writeJsonFile(
      this.path,
      this.integrity === undefined
        ? body
        : this.integrity.sign(body as unknown as Record<string, unknown>),
    );
    this.onWrite?.();
    return next;
  }
}

export interface CapabilityUsageRecord {
  readonly networkCalls: number;
  readonly modelCalls: number;
  readonly modelRequestChars: number;
  readonly modelResponseChars: number;
  readonly updatedAt: string;
}

export interface CapabilityUsageDelta {
  readonly networkCalls?: number;
  readonly modelCalls?: number;
  readonly modelRequestChars?: number;
  readonly modelResponseChars?: number;
}

const USAGE_LIMIT_PACKS = 200;

const countOf = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;

export class CapabilityUsageStore {
  readonly path: string;
  private readonly integrity: RecordIntegrity | undefined;
  private readonly now: () => Date;

  constructor(dataDir: string, options: { readonly integrity?: RecordIntegrity; readonly now?: () => Date } = {}) {
    this.path = join(dataDir, DATA_NAMESPACE, CAPABILITY_USAGE_FILE);
    this.integrity = options.integrity;
    this.now = options.now ?? (() => new Date());
  }

  /** 读用量表；缺失、损坏或签名不符都按空表（用量计数不是安全台账，不拿来拦调用）。 */
  read(): Record<string, CapabilityUsageRecord> {
    const raw = readJsonObject(this.path);
    if (raw === undefined) return {};
    if (this.integrity !== undefined && this.integrity.verify(raw) !== 'ok') return {};
    const packs = raw['packs'];
    if (!isRecord(packs)) return {};
    const out: Record<string, CapabilityUsageRecord> = {};
    for (const [packId, value] of Object.entries(packs)) {
      if (!isRecord(value)) continue;
      const updatedAt = value['updatedAt'];
      if (typeof updatedAt !== 'string') continue;
      out[packId] = {
        networkCalls: countOf(value['networkCalls']),
        modelCalls: countOf(value['modelCalls']),
        modelRequestChars: countOf(value['modelRequestChars']),
        modelResponseChars: countOf(value['modelResponseChars']),
        updatedAt,
      };
    }
    return out;
  }

  get(packId: string): CapabilityUsageRecord | undefined {
    const all = this.read();
    return Object.hasOwn(all, packId) ? all[packId] : undefined;
  }

  /** 累加一次调用的用量并落盘；写失败抛错（调用方决定吞掉，不影响工具结果）。 */
  add(packId: string, delta: CapabilityUsageDelta): CapabilityUsageRecord {
    const all = this.read();
    const prev = Object.hasOwn(all, packId) ? all[packId] : undefined;
    const next: CapabilityUsageRecord = {
      networkCalls: (prev?.networkCalls ?? 0) + (delta.networkCalls ?? 0),
      modelCalls: (prev?.modelCalls ?? 0) + (delta.modelCalls ?? 0),
      modelRequestChars: (prev?.modelRequestChars ?? 0) + (delta.modelRequestChars ?? 0),
      modelResponseChars: (prev?.modelResponseChars ?? 0) + (delta.modelResponseChars ?? 0),
      updatedAt: this.now().toISOString(),
    };
    const merged: Record<string, CapabilityUsageRecord> = { ...all, [packId]: next };
    let packs = merged;
    const keys = Object.keys(merged);
    if (keys.length > USAGE_LIMIT_PACKS) {
      const drop = keys
        .map((key) => ({ key, at: merged[key]?.updatedAt ?? '' }))
        .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
        .slice(0, keys.length - USAGE_LIMIT_PACKS)
        .map((item) => item.key);
      packs = {};
      for (const key of keys) if (!drop.includes(key)) packs[key] = merged[key] as CapabilityUsageRecord;
    }
    const body = { version: 1 as const, packs };
    writeJsonFile(
      this.path,
      this.integrity === undefined
        ? body
        : this.integrity.sign({
            ...body,
            integrity: { version: 1 as const, algorithm: 'hmac-sha256' as const },
          } as unknown as Record<string, unknown>),
    );
    return next;
  }
}
