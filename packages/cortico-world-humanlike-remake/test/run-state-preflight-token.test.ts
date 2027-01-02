import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { PACK_IMPLEMENTATION, TOOL_HARD_LIMITS } from 'humanlike-playbook-schema';
import { readPackDirectory } from '../src/index.ts';
import { contentHashOf } from '../src/reviewed/manifest.ts';
import { SESSION_A, askPrivate, invokePanel } from './helpers/default-pack.ts';
import { packHarness, type PackHarness } from './helpers/pack-harness.ts';
import { writePack } from './helpers/pack.ts';
import { callExec, isFailed, textOf } from './helpers/world.ts';

const PACK = 'preflight-token-pack';
const VERSION = '0.1.0';
const MODULE = 'garden';
const CODE_FILE = 'modules/garden/run.mjs';

const CODE = [
  'export function run(context) {',
  '  if (context.tool === undefined) return { ok: true };',
  '  if (context.tool === "plain_c") return "plain-ran";',
  '  const before = context.state ? context.state.value : 0;',
  '  return { op: "replace", value: before + 2 };',
  '}',
  '',
].join('\n');

async function harness(t: TestContext): Promise<PackHarness> {
  const h = await packHarness(t, {
    dataDirPrefix: 'pf-tok-',
    botDirPrefix: 'pf-tok-bot-',
    cfg: { enabled: true, activePack: PACK, packsRoot: '' },
    writeSettings: () => {},
    start: false,
  });
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), {
    id: PACK,
    panelKeys: ['garden.enabled'],
    code: { [CODE_FILE]: CODE },
    modules: [
      {
        id: MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        code: CODE_FILE,
        state: [
          { name: 'bond', type: 'number', default: 0, min: 0, max: 100, scope: ['private', 'person'] },
        ],
        tools: [
          {
            id: 'inc_bond',
            implementation: PACK_IMPLEMENTATION,
            permissions: ['session.read.garden', 'state.write.garden'],
            runState: { name: 'bond', access: 'update' },
          },
          { id: 'plain_c', implementation: PACK_IMPLEMENTATION, permissions: ['session.read.garden'] },
        ],
      },
    ],
  });
  h.world.refresh();
  await h.world.start(h.host);
  await askPrivate(h, '你好呀');
  return h;
}

let seq = 0;
function call(h: PackHarness, toolId: string, extraArgs: Record<string, unknown> = {}) {
  seq += 1;
  return callExec(
    h.world,
    {
      operationId: `pf-${seq}`,
      packVersion: VERSION,
      moduleId: MODULE,
      toolId,
      args: { ...extraArgs, nonce: seq },
    },
    SESSION_A,
  );
}

async function grantsFor(h: PackHarness, level: string): Promise<number> {
  const grants = (await invokePanel(h, 'grants')) as Array<{ level: string }>;
  return grants.filter((g) => g.level === level).length;
}

async function setIso(h: PackHarness, level: 'block' | 'worker' | 'subprocess'): Promise<void> {
  const packDir = join(h.dataDir, 'humanlike-remake', 'packs', PACK);
  const hash = contentHashOf(readPackDirectory(packDir));
  await invokePanel(h, 'setIsolation', [{ packId: PACK, hash, level }]);
}

async function confirmLatestPending(h: PackHarness, toolId: string): Promise<void> {
  const pending = (await invokePanel(h, 'pending')) as Array<{
    id: string;
    tool: { toolId: string };
    status: string;
  }>;
  const req = pending.find((p) => p.tool.toolId === toolId && p.status === 'pending');
  assert.ok(req !== undefined, `应有 ${toolId} 的待确认请求，实际 ${JSON.stringify(pending)}`);
  await invokePanel(h, 'confirm', [req.id]);
}

test('前置拒绝不消费令牌：A/B runState 工具在隔离阻断时不焚毁运行确认，恢复隔离后免重复确认直接执行', async (t) => {
  const h = await harness(t);
  await setIso(h, 'worker');

  // 先拿到 B 级数据授权（每次点 pending 中的确认直到 grants 里有 B）。
  for (let i = 0; i < 4 && (await grantsFor(h, 'B')) === 0; i += 1) {
    await call(h, 'inc_bond');
    await confirmLatestPending(h, 'inc_bond');
  }
  assert.equal(await grantsFor(h, 'B'), 1, 'B 级数据授权已就绪');
  assert.equal(await grantsFor(h, 'C'), 0, '此时尚未授予本次 C 级运行确认');

  // 切到阻断隔离，再走一次调用拿到 C 级运行确认并确认。
  await setIso(h, 'block');
  await call(h, 'inc_bond');
  await confirmLatestPending(h, 'inc_bond');
  assert.equal(await grantsFor(h, 'C'), 1, 'C 级运行确认已登记待执行');

  // 新 operationId 触发前置拒绝：隔离阻断未运行代码，令牌必须保留。
  const refusedResult = await call(h, 'inc_bond');
  const refused = textOf(refusedResult);
  assert.ok(isFailed(refusedResult), `阻断下应失败：${refused}`);
  assert.ok(!refused.includes('未知'), `前置拒绝应是确定失败而不是结果未知：${refused}`);
  assert.equal(await grantsFor(h, 'C'), 1, `前置拒绝未执行代码，C 级运行确认不应被焚毁（grants=${await grantsFor(h, 'C')}）`);

  // 恢复 worker 隔离后用新 operationId 重试：直接执行成功，不再次索要 C 级确认。
  await setIso(h, 'worker');
  const retried = textOf(await call(h, 'inc_bond'));
  assert.ok(!retried.includes('未授权') && !retried.includes('确认'), `恢复隔离后不应再要确认：${retried}`);
  assert.ok(retried.includes('2') || retried.includes('已更新为'), `应返回写入 2 的结果：${retried}`);
  assert.equal(await grantsFor(h, 'C'), 0, '真正执行后该次 C 级确认才消耗掉');
});

test('runState 参数超过字节上限时不扣确认，改正后只能执行一次', async (t) => {
  const h = await harness(t);
  await setIso(h, 'worker');
  await call(h, 'inc_bond');
  await confirmLatestPending(h, 'inc_bond');
  assert.equal(await grantsFor(h, 'B'), 1);
  await call(h, 'inc_bond');
  await confirmLatestPending(h, 'inc_bond');
  assert.equal(await grantsFor(h, 'C'), 1);

  // UTF-8 序列化后只超出一个字节。字符数仍在上限内。
  const limit = TOOL_HARD_LIMITS.maxArgsBytes;
  const padding = limit - Buffer.byteLength(JSON.stringify({ note: '花' }));
  const send = (extra: number) => callExec(h.world, {
    operationId: `bytes-${++seq}`, packVersion: VERSION, moduleId: MODULE, toolId: 'inc_bond',
    args: { note: '花' + 'x'.repeat(padding + extra) },
  }, SESSION_A);
  const refused = await send(1);
  assert.ok(isFailed(refused));
  assert.ok(textOf(refused).includes(`参数不合法：args 有 ${limit + 1} 字节，超过上限 ${limit}`));
  assert.equal(await grantsFor(h, 'C'), 1);
  assert.equal(await grantsFor(h, 'B'), 1);

  assert.match(textOf(await send(0)), /已更新为[^。]*2/);
  assert.equal(await grantsFor(h, 'C'), 0);
  assert.equal(await grantsFor(h, 'B'), 1);
  assert.match(textOf(await call(h, 'inc_bond')), /确认/);
});

test('前置拒绝不消费令牌：旧版纯文本 pack.run（C 级）在隔离阻断拒绝时同样保留令牌', async (t) => {
  const h = await harness(t);
  await setIso(h, 'block');

  await call(h, 'plain_c');
  await confirmLatestPending(h, 'plain_c');
  assert.equal(await grantsFor(h, 'C'), 1, '旧 C 工具确认令牌已就位');

  const refused = await call(h, 'plain_c');
  assert.ok(isFailed(refused), textOf(refused));
  assert.equal(await grantsFor(h, 'C'), 1, '旧 C 工具的前置拒绝也不应焚毁令牌');

  await setIso(h, 'worker');
  const retried = textOf(await call(h, 'plain_c'));
  assert.match(retried, /plain-ran/, `恢复隔离后应凭保留的确认直接执行：${retried}`);
  assert.equal(await grantsFor(h, 'C'), 0, '执行后令牌才消耗');
});

test('前置拒绝不消费令牌：文件清单哈希在确认后被改动时拒运行且不焚毁令牌，恢复文件后可执行', async (t) => {
  const h = await harness(t);
  await setIso(h, 'worker');

  await call(h, 'plain_c');
  await confirmLatestPending(h, 'plain_c');
  assert.equal(await grantsFor(h, 'C'), 1);

  const codePath = join(h.dataDir, 'humanlike-remake', 'packs', PACK, CODE_FILE);
  writeFileSync(codePath, `${CODE}\n// tampered after confirmation\n`, 'utf8');

  const refused = textOf(await call(h, 'plain_c'));
  assert.ok(!refused.includes('plain-ran'), `清单不符不应运行代码：${refused}`);
  assert.ok(!refused.includes('未知'), `前置清单拒绝是确定失败：${refused}`);
  assert.equal(await grantsFor(h, 'C'), 1, '清单前置拒绝后 C 级令牌应保留');

  // 恢复原字节后重试（另开新 operationId）：直接执行成功。
  writeFileSync(codePath, CODE, 'utf8');
  const retried = textOf(await call(h, 'plain_c'));
  assert.match(retried, /plain-ran/, `恢复文件后应凭保留的确认直接执行：${retried}`);
});

test('前置拒绝不消费令牌：参数超 maxArgsBytes 在消费前被拒，缩小参数换新 operationId 直接执行', async (t) => {
  const h = await harness(t);
  // 先在 block 隔离下把 C 级运行确认准备好，再切回 worker 隔离（确保唯一拦截点是参数大小）。
  await setIso(h, 'block');
  await call(h, 'plain_c');
  await confirmLatestPending(h, 'plain_c');
  assert.equal(await grantsFor(h, 'C'), 1, 'C 级确认已就位');
  await setIso(h, 'worker');

  const oversized = 'x'.repeat(8000);
  const refusedResult = await call(h, 'plain_c', { payload: oversized });
  const refused = textOf(refusedResult);
  assert.ok(!refused.includes('plain-ran'), `超参数上限不得执行代码：${refused}`);
  assert.ok(!refused.includes('未知'), `参数拒绝属执行前确定失败：${refused}`);
  assert.ok(refused.includes('参数') || refused.includes('上限') || refused.includes('字节'), `回执应说明参数/字节上限：${refused}`);
  assert.equal(await grantsFor(h, 'C'), 1, `参数前置拒绝未执行代码，C 级确认不应被焚毁（grants=${await grantsFor(h, 'C')}）`);

  const retried = textOf(await call(h, 'plain_c'));
  assert.match(retried, /plain-ran/, `缩小参数换新 operationId 后应凭保留确认直接执行：${retried}`);
  assert.equal(await grantsFor(h, 'C'), 0, '真正执行后令牌才消耗');
});
