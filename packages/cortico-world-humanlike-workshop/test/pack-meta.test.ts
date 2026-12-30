/**
 * 包根元信息（#29 的一轴）：
 * - 读取与共享校验器同一 YAML 方言：嵌套映射读成「未声明」，`...` 之后的字段能补读；
 * - 写入逐字节保留：混合换行不被统一、末尾无换行不被补、字段插在 `...` 之前；
 * - credits 合并只去重不删除，比较时 credits 顺序不敏感。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { PackFile } from 'humanlike-playbook-schema';
import {
  mergeCredits,
  readPackMeta,
  samePackMeta,
  writePackMeta,
} from '../src/pack-meta.ts';

const onlyRoot = (text: string): PackFile[] => [{ path: 'playbook.yaml', text }];

const rootText = (files: readonly PackFile[]): string =>
  files.find((file) => file.path === 'playbook.yaml')?.text ?? '';

/* ── 读取：共享 YAML 方言 ───────────────────────────────────────── */

test('readPackMeta：嵌套映射不是根字段，读成未声明', () => {
  assert.deepEqual(readPackMeta(onlyRoot('author:\n  name: X\n  email: x@example.com\n')), {});
  assert.deepEqual(readPackMeta(onlyRoot('author: {name: X, email: x@example.com}\n')), {});
  assert.deepEqual(readPackMeta(onlyRoot('credits:\n  - name: X\n')), {});
});

test('readPackMeta：标量、引号、行内与块序列、注释', () => {
  assert.deepEqual(readPackMeta(onlyRoot('author: A\n')), { author: 'A' });
  assert.deepEqual(readPackMeta(onlyRoot('author: [A, B]\n')), { author: ['A', 'B'] });
  assert.deepEqual(readPackMeta(onlyRoot('author:\n  - A\n  - B\n')), { author: ['A', 'B'] });
  assert.deepEqual(readPackMeta(onlyRoot('author: "A # 不是注释" # 注释\n')), {
    author: 'A # 不是注释',
  });
  assert.deepEqual(readPackMeta(onlyRoot("author: 'O''Brien'\n")), { author: "O'Brien" });
  assert.deepEqual(readPackMeta(onlyRoot('license: MIT\nhomepage: https://example.com/x\n')), {
    license: 'MIT',
    homepage: 'https://example.com/x',
  });
});

test('readPackMeta：空值、null、空数组都不算声明', () => {
  assert.deepEqual(readPackMeta(onlyRoot('author:\n')), {});
  assert.deepEqual(readPackMeta(onlyRoot('author: null\n')), {});
  assert.deepEqual(readPackMeta(onlyRoot('author: []\n')), {});
  assert.deepEqual(readPackMeta(onlyRoot('credits: [ ]\n')), {});
});

test('readPackMeta：`...` 之后的元信息从后续文档补读，第一份文档优先', () => {
  assert.deepEqual(readPackMeta(onlyRoot('id: x\n...\nauthor: Z\ncredits: [Q]\n')), {
    author: 'Z',
    credits: ['Q'],
  });
  assert.deepEqual(readPackMeta(onlyRoot('author: A\n...\nauthor: B\ncredits: [Q]\n')), {
    author: 'A',
    credits: ['Q'],
  });
});

test('readPackMeta：没有根文件或 YAML 不可读就是空', () => {
  assert.deepEqual(readPackMeta([{ path: 'x.md', text: 'author: A\n' }]), {});
  assert.deepEqual(readPackMeta(onlyRoot('{{{\n')), {});
});

/* ── 写入：逐字节保留 ──────────────────────────────────────────── */

test('writePackMeta：混合换行不被统一', () => {
  const written = writePackMeta(onlyRoot('id: x\r\nauthor: A\nnote: y\r\n'), {
    author: 'B',
    credits: ['H'],
  });
  assert.equal(written.ok, true);
  if (!written.ok) return;
  assert.equal(rootText(written.files), 'id: x\r\nauthor: B\nnote: y\r\ncredits:\r\n  - H\r\n');
});

test('writePackMeta：末尾没有换行就不补', () => {
  const written = writePackMeta(onlyRoot('id: x\nauthor: A'), { author: 'B', credits: ['H'] });
  assert.equal(written.ok, true);
  if (!written.ok) return;
  assert.equal(rootText(written.files), 'id: x\nauthor: B\ncredits:\n  - H');
});

test('writePackMeta：新字段插在 `...` 之前，不追加到文档结束符之后', () => {
  const written = writePackMeta(onlyRoot('id: x\nauthor: A\n...\n# trailer\n'), {
    author: 'B',
    credits: ['H'],
  });
  assert.equal(written.ok, true);
  if (!written.ok) return;
  const text = rootText(written.files);
  assert.equal(text, 'id: x\nauthor: B\ncredits:\n  - H\n...\n# trailer\n');
  assert.deepEqual(readPackMeta(written.files), { author: 'B', credits: ['H'] });
});

test('writePackMeta：其它行逐字保留，再写一次逐字节相同', () => {
  const source = '# 头注释\nid: x\nversion: 0.1.0\n\n# 尾注释\n';
  const first = writePackMeta(onlyRoot(source), { author: 'Z', credits: ['A', 'B'] });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.ok(rootText(first.files).startsWith('# 头注释\nid: x\nversion: 0.1.0\n\n# 尾注释\nauthor: Z\n'));

  const second = writePackMeta(first.files, { author: 'Z', credits: ['A', 'B'] });
  assert.equal(second.ok, true);
  if (second.ok) assert.equal(rootText(second.files), rootText(first.files));
  assert.deepEqual(readPackMeta(first.files), { author: 'Z', credits: ['A', 'B'] });
});

test('writePackMeta：credits 为空写空数组；没有根文件就拒绝', () => {
  const written = writePackMeta(onlyRoot('id: x\n'), { author: 'Z', credits: [] });
  assert.equal(written.ok, true);
  if (written.ok) assert.match(rootText(written.files), /credits: \[\]/);

  const missing = writePackMeta([{ path: 'x.md', text: '' }], { author: 'Z', credits: [] });
  assert.equal(missing.ok, false);
});

/* ── credits 合并与比较 ────────────────────────────────────────── */

test('mergeCredits：只去重不删除，源 credits 里的当前制作者保留', () => {
  assert.deepEqual(mergeCredits('maker', {}), ['HorizonCloudy', 'ALonT1']);
  assert.deepEqual(mergeCredits('maker', { author: 'X', credits: ['ALonT1', 'X', 'Y'] }), [
    'HorizonCloudy',
    'ALonT1',
    'X',
    'Y',
  ]);
  // 源 credits 显式致谢当前制作者：保留，不因「是我」删掉。
  assert.deepEqual(mergeCredits('X', { credits: ['X'] }), ['HorizonCloudy', 'ALonT1', 'X']);
  // 源 author 就是当前制作者：author 字段已写明，不重复追加。
  assert.deepEqual(mergeCredits('X', { author: 'X' }), ['HorizonCloudy', 'ALonT1']);
});

test('mergeCredits：导出 → 导入 → 再导出保持稳定', () => {
  const first = mergeCredits('maker', { author: 'X', credits: ['X'] });
  const second = mergeCredits('maker', { author: 'maker', credits: first });
  assert.deepEqual(second, first);
});

test('samePackMeta：credits 按集合比较，author 仍按顺序', () => {
  assert.equal(samePackMeta({ credits: ['A', 'B'] }, { credits: ['B', 'A'] }), true);
  assert.equal(samePackMeta({ credits: ['A', 'A', 'B'] }, { credits: ['B', 'A'] }), true);
  assert.equal(samePackMeta({ author: ['A', 'B'] }, { author: ['B', 'A'] }), false);
  assert.equal(samePackMeta({ license: 'MIT ' }, { license: 'MIT' }), true);
});

test('写署名不吞掉中文、显式或带引号的备注，备注后的署名也只更新一次', () => {
  for (const note of ['x-备注: {flows: [a,b]}   # 留下', '? x-note\n: {callers: [ok]}', '"x-note": 9007199254740993']) {
    for (const fields of [[note, 'author: A'], ['author: A', note]]) {
      const input = ['id: x', ...fields, 'credits: []', ''].join('\n');
      const result = writePackMeta(onlyRoot(input), { author: 'B', credits: [] });
      assert.ok(result.ok);
      assert.equal(rootText(result.files), input.replace('author: A', 'author: B'));
    }
  }
});

test('行内清单更新署名和补入致谢仍保留备注原文', () => {
  const note = '"x-note": {flows: [x,y], callers: [a], record: 9007199254740993}';
  for (const text of [`{id: x, ${note}, author: old}`, `{id: x, ${note},} # 注释`]) {
    const result = writePackMeta(onlyRoot(text), { author: 'A', credits: ['B'] });
    assert.ok(result.ok);
    assert.ok(rootText(result.files).includes(note));
    assert.deepEqual(readPackMeta(result.files), { author: 'A', credits: ['B'] });
    const again = writePackMeta(result.files, { author: 'A', credits: ['B'] });
    assert.deepEqual(again, result);
  }
});

test('写署名不能把备注里的别名改指到别的值，也留不下半成品', () => {
  // 同名锚点写了两处：替换 author 那一行会让 *m 改指 license。
  const shared = 'id: x\nlicense: &m MIT\nauthor: &m Alice\nx-note: {author: *m}\n';
  const rebinding = writePackMeta(onlyRoot(shared), { author: 'Bob', credits: [] });
  assert.equal(rebinding.ok, false, '别名重绑定必须拒绝，不能悄悄改写未编辑内容');
  assert.match(rebinding.ok ? '' : rebinding.reason, /x-note\.author/);
  assert.deepEqual(readPackMeta(onlyRoot(shared)), { author: 'Alice', license: 'MIT' });

  // author 那一行是唯一带锚点的一行：替换后别名解析不了，同样拒绝。
  const single = 'id: x\nlicense: MIT\nauthor: &m Alice\nx-note: {author: *m}\n';
  const dangling = writePackMeta(onlyRoot(single), { author: 'Bob', credits: [] });
  assert.equal(dangling.ok, false);
  assert.match(dangling.ok ? '' : dangling.reason, /别名/);

  // 锚点留在不动的行上时照常写入，原文与引用都不变。
  const kept = writePackMeta(onlyRoot('id: x\nlicense: &m MIT\nauthor: Alice\nx-note: {license: *m}\n'), {
    author: 'Bob',
    credits: [],
  });
  assert.equal(kept.ok, true, JSON.stringify(kept));
  if (!kept.ok) return;
  assert.match(rootText(kept.files), /license: &m MIT/);
  assert.match(rootText(kept.files), /x-note: \{license: \*m\}/);
  assert.deepEqual(readPackMeta(kept.files), { author: 'Bob', license: 'MIT' });
});

test('writePackMeta：字段区间不越文档、不吞引号键（审查 M54）', () => {
  const multi = 'id: x\nauthor: A\ncredits: []\n...\nlicense: MIT\nhomepage: https://e.x\n';
  const first = writePackMeta(onlyRoot(multi), { author: 'B', credits: [] });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const written = rootText(first.files);
  assert.match(written, /license: MIT/, '第二份文档的字段不能被吞掉');
  assert.match(written, /homepage: https:\/\/e\.x/);
  assert.match(written, /\.\.\./, '文档分隔标记要留着');

  const quoted = "id: x\nauthor: A\n'license': MIT\n";
  const second = writePackMeta(onlyRoot(quoted), { author: 'B', credits: [] });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  const kept = rootText(second.files);
  assert.match(kept, /'license': MIT/, '引号写法的顶层键不能被上一个字段吞掉');
});
