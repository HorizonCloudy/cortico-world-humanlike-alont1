// 读一行一个 JSON 对象的 .jsonl 夹具，给逐条比对的回归测试用。
// 仓库根在这里自己算，不导入 ./git-fixture.ts：那个模块一被导入就建临时目录并注册清理钩子，本函数用不着。
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

// rel 相对仓库根。按 UTF-8 读文本，要求以换行结尾，逐行 JSON.parse 成普通对象后返回。
export function fixtureLines(rel: string): Record<string, unknown>[] {
  const file = resolve(repoRoot, rel)
  const text = readFileSync(file, 'utf8')
  if (!text.endsWith('\n')) throw new Error(`${file} 不以换行结尾`)
  const lines = text.split('\n').slice(0, -1)
  return lines.map((line, index) => {
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch (err) {
      throw new Error(`${file} 第 ${index + 1} 行不是合法 JSON：${String(err)}`)
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error(`${file} 第 ${index + 1} 行不是 JSON 对象`)
    }
    return value as Record<string, unknown>
  })
}
