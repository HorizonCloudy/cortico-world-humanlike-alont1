// 调用方只从这里取 git diff 的共享参数。调用方追加自己的范围参数。
// 这些选项阻止 textconv、外部 diff 与本地前缀配置改写输出。
export const GIT_DIFF_GUARD_ARGS = [
  '-c',
  'core.quotePath=false',
  '-c',
  'diff.noprefix=false',
  '-c',
  'diff.mnemonicPrefix=false',
  'diff',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--src-prefix=a/',
  '--dst-prefix=b/',
]

// git 按原始字节计行号。UTF-16 的 0x0A 可能落在字符中间。
// 两种口径的换行数不一致时返回错误文案。调用方收到文案后必须失败。
export function newlineCaliberError(file, bytes, text) {
  let raw = 0
  for (const byte of bytes) if (byte === 0x0a) raw += 1
  const decoded = (text.match(/\n/g) ?? []).length
  if (raw === decoded) return null
  return `${file}: 行号口径不一致（原始字节 ${raw} 处换行，解码后 ${decoded} 处），无法判定新增行`
}
