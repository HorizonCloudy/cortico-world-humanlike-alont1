/**
 * 面板默认值：读包内 fields.yaml 里每个字段声明的 default。
 *
 * 壳用它判定模块开关的缺省值（例如 real.enabled 默认 false）：设置文件里没写过
 * 这个键时，按包声明的默认值而不是一律启用。工坊与壳共用同一份解析，不各写一套。
 *
 * 解析失败或形状不对时返回空表：合法包已经过 validatePack，不会走到这里；
 * 空表等于沿用旧行为（未写设置一律启用），不让坏 YAML 把模块全部关掉。
 */
import { parse } from 'yaml'
import { isUnsafePanelKey } from './guards.ts'
import type { PanelFieldSpec } from './reads.ts'

/** 面板文档的一条：键与字段声明（字段声明可能是任何形状，由调用方判定）。 */
export interface PanelEntry {
  readonly key: string
  readonly field: unknown
}

/**
 * 已解析的面板文档 → 键值条目；不是「键 → 字段声明」的对象时返回 undefined。
 * 校验器（判形状与引用）与工坊（判读取方）共用这一份，不各自解析一遍。
 */
export function panelEntries(parsed: unknown): PanelEntry[] | undefined {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  return Object.entries(parsed as Record<string, unknown>).map(([key, field]) => ({ key, field }))
}

/** 面板字段声明里 dependsOn 指向的键（去重，按首次出现顺序）。 */
export function panelDependencies(entries: readonly PanelEntry[]): string[] {
  const dependencies: string[] = []
  for (const entry of entries) {
    if (entry.field === null || typeof entry.field !== 'object' || Array.isArray(entry.field)) {
      continue
    }
    const dependsOn = (entry.field as Record<string, unknown>)['dependsOn']
    if (!Array.isArray(dependsOn)) continue
    for (const dependency of dependsOn) {
      if (typeof dependency === 'string' && !dependencies.includes(dependency)) {
        dependencies.push(dependency)
      }
    }
  }
  return dependencies
}

/** 面板键 → 字段声明里的 default（原样，可能是 boolean、string、number）。 */
export function panelDefaults(
  files: ReadonlyMap<string, string>,
  panelPath: string | undefined,
): ReadonlyMap<string, unknown> {
  const defaults = new Map<string, unknown>()
  if (panelPath === undefined) return defaults
  const text = files.get(panelPath)
  if (text === undefined) return defaults
  let parsed: unknown
  try {
    parsed = parse(text)
  } catch {
    return defaults
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults
  for (const [key, field] of Object.entries(parsed as Record<string, unknown>)) {
    if (isUnsafePanelKey(key)) continue
    if (field === null || typeof field !== 'object' || Array.isArray(field)) continue
    const record = field as Record<string, unknown>
    if (Object.hasOwn(record, 'default')) defaults.set(key, record['default'])
  }
  return defaults
}

/**
 * 面板键 → 读取绑定需要的字段声明（type / default / min / max / values）。
 * 坏 YAML 或形状不对时返回空表：合法包已过校验器，这里只服务运行期解析。
 */
export function panelSpecs(
  files: ReadonlyMap<string, string>,
  panelPath: string | undefined,
): Record<string, PanelFieldSpec> {
  const specs: Record<string, PanelFieldSpec> = {}
  if (panelPath === undefined) return specs
  const text = files.get(panelPath)
  if (text === undefined) return specs
  let parsed: unknown
  try {
    parsed = parse(text)
  } catch {
    return specs
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return specs
  for (const [key, field] of Object.entries(parsed as Record<string, unknown>)) {
    if (isUnsafePanelKey(key)) continue
    if (field === null || typeof field !== 'object' || Array.isArray(field)) continue
    const record = field as Record<string, unknown>
    specs[key] = {
      ...(typeof record['type'] === 'string' ? { type: record['type'] } : {}),
      ...(Object.hasOwn(record, 'default') ? { default: record['default'] } : {}),
      ...(typeof record['min'] === 'number' && Number.isFinite(record['min']) ? { min: record['min'] } : {}),
      ...(typeof record['max'] === 'number' && Number.isFinite(record['max']) ? { max: record['max'] } : {}),
      ...(Array.isArray(record['values'])
        ? { values: record['values'].filter((value): value is string => typeof value === 'string') }
        : {}),
    }
  }
  return specs
}
