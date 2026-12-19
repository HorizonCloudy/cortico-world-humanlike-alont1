/**
 * 短文本工具：登录模块与 FFA 信封共用一份截断，避免各写一段。
 */

/** 截到最多 max 个 UTF-16 码元；用于昵称、来源名这类只做展示的短文本。 */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max);
}
