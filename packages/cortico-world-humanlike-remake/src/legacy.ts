/**
 * 双写权：读部署配置里旧世界（单体人味）的启用位。
 *
 * 三态，而不是一个布尔：
 * - enabled：旧世界明确启用 → 新版必须让位。
 * - disabled：旧世界没有配置段或明确关闭 → 新版可启用。
 * - unknown：配置缺失/不可解析、或 enabled 字段缺失/不是布尔 → 读不到就 fail-closed。
 *
 * 这是对契约「字段缺失一律 fail-closed」的解释：worlds 段或 worlds.humanlike 段缺失表示
 * 旧世界根本没被配置过，不能是「启用」；而 enabled 字段本身缺失或形状不对时，我们无从判断，
 * 只能按 unknown 拒绝。契约里的旧世界永远是 worlds.humanlike，不看别的 id。
 */
import { join } from 'node:path';
import { readJsonFile } from './io.ts';
import { isRecord } from './util.ts';

/** 旧世界（单体人味）的 World id；它的启用位是双写权的唯一判据。 */
export const LEGACY_WORLD_ID = 'humanlike';

export type LegacyGate =
  | { readonly state: 'enabled' | 'disabled' }
  | { readonly state: 'unknown'; readonly reason: string };

export function readLegacyEnableGate(botDir: string): LegacyGate {
  const path = join(botDir, 'config.json');
  const read = readJsonFile(path);
  if (!read.ok) {
    return { state: 'unknown', reason: `读不到旧世界启用位（${path}）：${read.reason}` };
  }

  const worlds = isRecord(read.value) ? read.value['worlds'] : undefined;
  if (!isRecord(worlds)) return { state: 'disabled' };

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

/**
 * 写权被占时的统一文案；start、preflight、list、exec 四处共用。
 * disabled 返回 undefined。
 */
export function legacyWriteHolderReason(gate: LegacyGate): string | undefined {
  if (gate.state === 'enabled') {
    return `旧版人味正在运行（worlds.${LEGACY_WORLD_ID}.enabled=true），先停用它再启用重制版`;
  }
  if (gate.state === 'unknown') {
    return `${gate.reason}；按契约 fail-closed，拒绝启用`;
  }
  return undefined;
}
