/**
 * 导出范围（#48）：
 * - 默认当前范围：私聊导出不吐群聊、群里导出不吐私聊；
 * - person 是上限，不自动扩权；
 * - 包级导出必须二次确认；
 * - 每次导出都记审计（谁/何时/范围）；
 * - 删除后重导旧备份、以及重启之后，正文都不可检索。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { HumanlikeRemakeWorld } from '../src/world.ts';
import {
  MEMORY_GROUP_SESSION,
  MEMORY_PACK_ID,
  MEMORY_SESSION_A,
  memoryAsk,
  memoryAskPrivate,
  memoryAuthorizeAndExec,
  memoryExec,
  memoryHarness,
  memoryPanel,
  type MemoryHarness,
} from './helpers/memory-pack.ts';
import { PACKAGE_DIR, textOf } from './helpers/world.ts';

interface BundleView {
  records: Array<{ id: string; text: string }>;
  scope?: { pack: string; location?: { kind: string; id: string }; subject?: string };
  manifest?: { scope: { pack: string }; operator: string; operatorPack: string };
}

test('导出默认当前范围：私聊不吐群聊，群里不吐私聊', async (t) => {
  const h = await memoryHarness(t, {
    scopes: [MEMORY_SESSION_A, MEMORY_GROUP_SESSION],
  });
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(
    h,
    'memory',
    'memory_remember',
    { text: '私聊暗号：紫罗兰' },
    { operationId: 'op-private' },
  );
  await memoryAsk(h, '大家好', {
    senderKey: 'group:g1',
    sessionKey: MEMORY_GROUP_SESSION,
    sender: 'u-a',
  });
  await memoryAuthorizeAndExec(
    h,
    'memory',
    'memory_remember',
    { text: '群聊暗号：向日葵' },
    { operationId: 'op-group', session: MEMORY_GROUP_SESSION },
  );

  // 工具导出：当前是 A 的私聊，person 只能是当前发言人。
  const privateText = textOf(
    await memoryExec(h, 'memory', 'memory_inspect', { person: 'u-a', export: true }),
  );
  const privateExport = JSON.parse(privateText.slice(privateText.indexOf('{'))) as BundleView;
  assert.ok(privateExport.records.some((record) => record.text.includes('紫罗兰')));
  assert.ok(!privateExport.records.some((record) => record.text.includes('向日葵')));

  // 面板导出：显式群范围只出群记录。
  const groupBundle = (await memoryPanel(h, 'export', [
    { scope: { location: { kind: 'group', id: 'g1' } } },
  ])) as BundleView;
  assert.ok(groupBundle.records.some((record) => record.text.includes('向日葵')));
  assert.ok(!groupBundle.records.some((record) => record.text.includes('紫罗兰')));
  assert.deepEqual(groupBundle.scope?.location, { kind: 'group', id: 'g1' });
  assert.equal(groupBundle.manifest?.operatorPack, MEMORY_PACK_ID);

  // 面板导出：显式私聊范围只出私聊记录。
  const privateBundle = (await memoryPanel(h, 'export', [
    { scope: { location: { kind: 'private', id: 'u-a' } } },
  ])) as BundleView;
  assert.ok(privateBundle.records.some((record) => record.text.includes('紫罗兰')));
  assert.ok(!privateBundle.records.some((record) => record.text.includes('向日葵')));
});

test('person 是上限：范围限定到某人后不能导出别人；包级导出要二次确认', async (t) => {
  const h = await memoryHarness(t, { scopes: [MEMORY_SESSION_A] });
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '一条记忆' }, { operationId: 'op-1' });

  await assert.rejects(
    memoryPanel(h, 'export', [
      { person: 'u-b', scope: { location: { kind: 'private', id: 'u-a' }, subject: 'u-a' } },
    ]),
    /person 是上限/,
  );
  await assert.rejects(memoryPanel(h, 'export', []), /包级导出/);
  await assert.rejects(memoryPanel(h, 'export', [{}]), /包级导出/);

  const packBundle = (await memoryPanel(h, 'export', [{ confirmPack: true }])) as BundleView;
  assert.equal(packBundle.scope?.pack, MEMORY_PACK_ID);
  assert.equal(packBundle.manifest?.scope.pack, MEMORY_PACK_ID);

  // 每次导出都记审计：谁、何时、范围。
  const audit = (await memoryPanel(h, 'exportAudit', [10])) as Array<{
    operator: string;
    scope: { pack: string };
    records: number;
    confirmedPack: boolean;
  }>;
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.confirmedPack, true);
  assert.equal(audit[0]!.scope.pack, MEMORY_PACK_ID);
  assert.equal(audit[0]!.operator, 'panel');
});

test('删除后重导旧备份与重启：正文不可检索（抑制表跨重启）', async (t) => {
  const h = await memoryHarness(t, { scopes: [MEMORY_SESSION_A] });
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(
    h,
    'memory',
    'memory_remember',
    { text: '备份暗号：风铃草' },
    { operationId: 'op-remember' },
  );
  // 旧备份（删除之前导出）。
  const backup = await memoryPanel(h, 'export', [{ scope: { subject: 'u-a' } }]);
  const { after } = await memoryAuthorizeAndExec(
    h,
    'memory',
    'memory_forget',
    { id: 'm1' },
    { operationId: 'op-forget' },
  );
  assert.match(after, /已忘掉 \[m1\]/);

  // 重导旧备份：恢复闸可验证，但正文被墓碑压制，导入 0 条。
  const imported = (await memoryPanel(h, 'import', [backup, 'merge'])) as {
    imported: number;
    suppressed: number;
  };
  assert.equal(imported.imported, 0);
  assert.equal(imported.suppressed, 1);
  const recall = textOf(await memoryExec(h, 'memory', 'memory_recall', { query: '风铃草' }));
  assert.match(recall, /没有找到相关记忆/);

  // 重启：同一个数据目录、新的 World 实例，抑制表仍有效。
  await h.world.stop();
  const restarted = new HumanlikeRemakeWorld({
    cfg: h.cfg,
    botDir: h.botDir,
    dataDir: h.dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
  });
  await restarted.start(h.host);
  t.after(async () => {
    await restarted.stop();
  });
  const h2: MemoryHarness = { ...h, world: restarted };
  // 新实例需要一轮新来信才建立当轮上下文（第一封只对齐游标基线，第二封才归入会话事实）。
  await memoryAskPrivate(h2, '在吗');
  await memoryAskPrivate(h2, '还在吗');
  const importedAfterRestart = (await memoryPanel(h2, 'import', [backup, 'merge'])) as {
    imported: number;
    suppressed: number;
  };
  assert.equal(importedAfterRestart.imported, 0);
  assert.equal(importedAfterRestart.suppressed, 1);
  const recallAfterRestart = textOf(
    await memoryExec(h2, 'memory', 'memory_recall', { query: '风铃草' }),
  );
  assert.match(recallAfterRestart, /没有找到相关记忆/);
});

test('删除预览：只算不写，命中范围与级联段都报出来', async (t) => {
  const h = await memoryHarness(t, { scopes: [MEMORY_SESSION_A] });
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '预览暗号：铃兰' }, { operationId: 'op-1' });
  const preview = (await memoryPanel(h, 'deletePreview', [{ person: 'u-a' }])) as {
    recordIds: string[];
    scopeLabel: string;
    preview: { tombstones: number; receipts: number; refusal?: string };
  };
  assert.deepEqual(preview.recordIds, ['m1']);
  assert.match(preview.scopeLabel, new RegExp(`包 ${MEMORY_PACK_ID}`));
  assert.equal(preview.preview.tombstones, 1);
  assert.ok(preview.preview.receipts >= 1);
  // 预览不写：记录还在，抑制表为空。
  const status = (await memoryPanel(h, 'status')) as {
    counts: { records: number };
    suppression: { count: number } | null;
  };
  assert.equal(status.counts.records, 1);
  assert.equal(status.suppression?.count ?? 0, 0);
});
