import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const shim = join(dirname(fileURLToPath(import.meta.url)), 'helpers', 'fake-date.cjs')
const DAY_MS = 86400000

/** 子进程里读一次 Date.now()。清掉 NODE_OPTIONS，避免父进程的偏移叠进来。 */
function nowWith(offsetDays: string | undefined, requireShim: boolean): number {
  const env = { ...process.env }
  delete env.NODE_OPTIONS
  delete env.FAKE_OFFSET_DAYS
  if (offsetDays !== undefined) env.FAKE_OFFSET_DAYS = offsetDays
  const args = requireShim ? ['--require', shim, '-e', 'console.log(Date.now())'] : ['-e', 'console.log(Date.now())']
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', env })
  assert.equal(result.status, 0, result.stderr)
  return Number(result.stdout.trim())
}

// 两次 spawn 之间的真实间隔只会让差值偏大，机器负载高时可达几十秒。
// 所以下界要精确（偏移没生效就是差 190 天），上界放宽到 10 分钟。
const SLACK_MS = 10 * 60 * 1000

test('fake-date 按天数偏移墙上时钟', () => {
  const real = nowWith(undefined, false)
  const shifted = nowWith('190', true)
  const delta = shifted - real
  assert.ok(
    delta >= 190 * DAY_MS && delta - 190 * DAY_MS < SLACK_MS,
    `偏移应至少 190 天且不超过 10 分钟误差，实际 ${delta / DAY_MS} 天`,
  )
})

test('fake-date 偏移 0 等于真实时钟，相对时间照常推进', () => {
  const real = nowWith(undefined, false)
  const zero = nowWith('0', true)
  const gap = zero - real
  assert.ok(gap >= 0 && gap < SLACK_MS, `偏移 0 应只剩 spawn 间隔，实际 ${gap}ms`)

  const env: NodeJS.ProcessEnv = { ...process.env, FAKE_OFFSET_DAYS: '190' }
  delete env.NODE_OPTIONS
  const result = spawnSync(
    process.execPath,
    ['--require', shim, '-e', 'const a=Date.now();const t=Date.now();while(Date.now()-t<20){};console.log(Date.now()-a)'],
    { encoding: 'utf8', env },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.ok(Number(result.stdout.trim()) >= 20, '偏移后 Date.now() 仍要推进')
})

test('fake-date 保留 Date() 不带 new 的调用形态', () => {
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE_OFFSET_DAYS: '190' }
  delete env.NODE_OPTIONS
  const code = [
    'const s = Date();',
    'if (typeof s !== "string") throw new Error("Date() 应返回字符串");',
    'if (!(new Date() instanceof Date)) throw new Error("instanceof 坏了");',
    'if (Date.parse("2026-12-17T10:00:00Z") !== 1797501600000) throw new Error("parse 被改了");',
    'if (new Date(0).getTime() !== 0) throw new Error("显式入参被偏移了");',
    'console.log(new Date(s).getUTCFullYear());',
  ].join('')
  const result = spawnSync(process.execPath, ['--require', shim, '-e', code], { encoding: 'utf8', env })
  assert.equal(result.status, 0, result.stderr)
  const year = Number(result.stdout.trim())
  const expected = new Date(nowWith('190', true)).getUTCFullYear()
  assert.equal(year, expected)
})

test('fake-date 对非法偏移明确报错', () => {
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE_OFFSET_DAYS: '不是数字' }
  delete env.NODE_OPTIONS
  const result = spawnSync(process.execPath, ['--require', shim, '-e', '0'], { encoding: 'utf8', env })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /FAKE_OFFSET_DAYS 不是数字/)
})