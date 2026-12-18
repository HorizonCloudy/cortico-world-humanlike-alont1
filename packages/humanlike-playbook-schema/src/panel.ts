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
    if (field === null || typeof field !== 'object' || Array.isArray(field)) continue
    const record = field as Record<string, unknown>
    if (Object.hasOwn(record, 'default')) defaults.set(key, record['default'])
  }
  return defaults
}
