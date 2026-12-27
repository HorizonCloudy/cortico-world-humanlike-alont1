/** 成本度量的共享口径：字节数与近似 token 只在这里定义一次。 */

/**
 * 近似 token 口径：UTF-8 字节数 / 2.2，四舍五入。
 *
 * 这个估算来自旧世界养成台（`src/footprint.ts`、`src/prompt.ts` 的 `bytes / 2.2`），
 * 不是壳的能力：壳没有 footprint。壳与工坊引用同一个常数，不各写一份。
 */
export const BYTES_PER_TOKEN = 2.2

/** UTF-8 字节数。手写而非 TextEncoder：共享包不需要 DOM lib，也不需要 Node。 */
export function utf8Length(text: string): number {
  let bytes = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
  }
  return bytes
}

/** 码点数：上限按人看到的字符算，不按 UTF-16 单元。 */
export function codePointLength(text: string): number {
  // 校验上限前，避免为整段输入创建数组。
  let count = 0
  for (const _ of text) count += 1
  return count
}
