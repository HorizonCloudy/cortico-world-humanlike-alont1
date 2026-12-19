/**
 * FFA 信封与壳的对照（#29）：同一批输入，工坊的解析 / 校验结果必须与壳一致。
 *
 * 壳只作 devDependency，仅在测试里深引它的 corpus/ffa.ts；这不是运行时依赖。
 * 表驱动：新增口径时两边一起跑，漂移会在这里失败。
 * 壳包可能正被并行任务修改：这里用非字面量的动态 import，不让工坊的 typecheck
 * 跟着壳的中间状态失败；装载不了就跳过并写明原因。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { FfaError, parseFfaEnvelope, verifyFfaSha as verifyWorkshopSha } from '../src/ffa-envelope.ts';

interface ShellFfa {
  parseFfaBundle(raw: string): { text: string; origin: string; title?: string; sha256?: string };
  verifyFfaSha(content: string, expected: string | undefined): void;
}

async function loadShellFfa(t: TestContext): Promise<ShellFfa | undefined> {
  try {
    const path = 'cortico-world-humanlike-remake/src/implementations/corpus/ffa.ts';
    return (await import(path)) as ShellFfa;
  } catch (error) {
    t.skip(`壳包当前不可装载（并行任务在改）：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

interface ParseCase {
  readonly label: string;
  readonly raw: string;
  readonly ok: boolean;
}

const PARSE_CASES: readonly ParseCase[] = [
  { label: 'text', raw: JSON.stringify({ text: 'hello' }), ok: true },
  { label: 'content', raw: JSON.stringify({ content: 'hello' }), ok: true },
  { label: 'body', raw: JSON.stringify({ body: 'hello' }), ok: true },
  {
    label: 'files 与 entries',
    raw: JSON.stringify({ files: [{ content: 'a' }, { text: 'b' }], entries: [{ content: 'c' }] }),
    ok: true,
  },
  { label: '多段空行连接', raw: JSON.stringify({ text: 'a', content: 'b' }), ok: true },
  { label: '首尾空白 trim', raw: JSON.stringify({ text: '  hi  ' }), ok: true },
  { label: '空白文本', raw: JSON.stringify({ text: '   ' }), ok: false },
  { label: '没有文本', raw: JSON.stringify({ item: 'x' }), ok: false },
  { label: '不是对象', raw: JSON.stringify(['x']), ok: false },
  { label: '不是 JSON', raw: 'not json', ok: false },
  {
    label: 'origin 截断到 120',
    raw: JSON.stringify({ text: 'x', item: 'i'.repeat(200), version: 'v'.repeat(200) }),
    ok: true,
  },
  {
    label: 'title 截断到 60',
    raw: JSON.stringify({ text: 'x', title: 't'.repeat(200) }),
    ok: true,
  },
];

test('FFA 解析与壳逐项一致（字段、拼接、trim、origin/title 上限）', async (t) => {
  const shell = await loadShellFfa(t);
  if (shell === undefined) return;
  for (const item of PARSE_CASES) {
    let shellContent: ReturnType<ShellFfa['parseFfaBundle']> | undefined;
    let shellError = false;
    try {
      shellContent = shell.parseFfaBundle(item.raw);
    } catch {
      shellError = true;
    }

    let workshop: ReturnType<typeof parseFfaEnvelope> | undefined;
    let workshopError = false;
    try {
      workshop = parseFfaEnvelope(item.raw);
    } catch (error) {
      workshopError = true;
      assert.ok(error instanceof FfaError, item.label);
    }

    assert.equal(workshopError, !item.ok, item.label);
    assert.equal(shellError, !item.ok, item.label);
    if (shellContent !== undefined && workshop !== undefined) {
      assert.equal(workshop.text, shellContent.text, item.label);
      assert.equal(workshop.origin, shellContent.origin, item.label);
      assert.equal(workshop.title, shellContent.title, item.label);
    }
  }
});

test('FFA sha256 校验与壳逐项一致（合法、大小写、形状不对、不符）', async (t) => {
  const shell = await loadShellFfa(t);
  if (shell === undefined) return;
  const content = 'hello\nworld';
  const digest = createHash('sha256').update(content, 'utf8').digest('hex');
  const cases: Array<string | undefined> = [
    undefined,
    '',
    digest,
    digest.toUpperCase(),
    '0'.repeat(64),
    'not-a-hash',
    digest.slice(0, 63),
  ];

  for (const expected of cases) {
    let shellError = false;
    try {
      shell.verifyFfaSha(content, expected);
    } catch {
      shellError = true;
    }
    let workshopError = false;
    try {
      verifyWorkshopSha(content, expected);
    } catch {
      workshopError = true;
    }
    assert.equal(workshopError, shellError, `expected=${String(expected)}`);
  }
});

test('对象形式的信封：壳只收字符串，工坊额外接受已解析对象', () => {
  const fromObject = parseFfaEnvelope({ item: 'demo', version: '1.0.0', text: 'hi' });
  const fromString = parseFfaEnvelope(JSON.stringify({ item: 'demo', version: '1.0.0', text: 'hi' }));
  assert.deepEqual(fromObject, fromString);
  assert.equal(fromObject.origin, 'FFA demo@1.0.0');
  assert.equal(fromObject.text, 'hi');
});
