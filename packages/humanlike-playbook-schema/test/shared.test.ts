import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BYTES_PER_TOKEN,
  ERROR_CODES,
  INJECTION_CHANNELS,
  INJECTION_DELIVERY,
  SKIP_REASON_TEXT,
  normalizePath,
  utf8Length,
} from '../src/index.ts'
import type { SkipReason } from '../src/index.ts'

test('normalizePath：合法路径只去掉空段与 .，不改变其余段', () => {
  assert.deepEqual(normalizePath('modules/lookup/prompt.md'), { ok: true, path: 'modules/lookup/prompt.md' })
  assert.deepEqual(normalizePath('./modules//lookup/./prompt.md'), { ok: true, path: 'modules/lookup/prompt.md' })
})

test('normalizePath：反斜杠、绝对路径、越界、空路径与不安全段都带稳定错误码', () => {
  const code = (raw: string): string => {
    const result = normalizePath(raw)
    return result.ok ? 'OK' : result.code
  }
  assert.equal(code('modules\\lookup\\prompt.md'), ERROR_CODES.PATH_BACKSLASH)
  assert.equal(code('/etc/passwd'), ERROR_CODES.PATH_ABSOLUTE)
  assert.equal(code('C:/outside.md'), ERROR_CODES.PATH_ABSOLUTE)
  assert.equal(code('../outside.md'), ERROR_CODES.PATH_ESCAPE)
  assert.equal(code('./'), ERROR_CODES.PATH_EMPTY)
  assert.equal(code('modules/aux.md'), ERROR_CODES.PATH_UNSAFE)
  assert.equal(code('modules/trailing.'), ERROR_CODES.PATH_UNSAFE)
})

test('SKIP_REASON_TEXT：每个 SkipReason 都有同一份中文文案', () => {
  const reasons: SkipReason[] = [
    'disabled',
    'unauthorized',
    'when_unmatched',
    'except_matched',
    'unknown_trigger',
    'unknown_channel',
    'conflict_lost',
    'requires_unmet',
    'duplicate_prompt',
  ]
  assert.deepEqual(Object.keys(SKIP_REASON_TEXT).sort(), [...reasons].sort())
  for (const reason of reasons) assert.ok(SKIP_REASON_TEXT[reason].length > 0, reason)
  assert.equal(SKIP_REASON_TEXT.disabled, '已停用')
  assert.equal(SKIP_REASON_TEXT.duplicate_prompt, '提示词重复合并')
})

test('INJECTION_DELIVERY：覆盖全部通道，只有工具回执是按需', () => {
  assert.deepEqual(Object.keys(INJECTION_DELIVERY).sort(), [...INJECTION_CHANNELS].sort())
  assert.deepEqual(INJECTION_DELIVERY, {
    static_prefix: 'auto',
    turn_event: 'auto',
    tool_receipt: 'on_demand',
  })
})

test('BYTES_PER_TOKEN 与 utf8Length：与 Buffer.byteLength 独立对照', () => {
  assert.equal(BYTES_PER_TOKEN, 2.2)
  for (const text of ['abc', '中文', '😀', 'a中😀']) {
    assert.equal(utf8Length(text), Buffer.byteLength(text, 'utf8'), text)
  }
})
