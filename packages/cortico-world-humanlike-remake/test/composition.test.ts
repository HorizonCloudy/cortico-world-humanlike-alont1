/**
 * Playbook 组合（#61）的壳侧行为：
 *
 * - 两个包同时启用不互相污染：前缀按槽位拼接、list 各自成段、exec 按包路由；
 * - 冲突有确定规则与说明：模块 id 先到先得，覆盖按包 id + 版本生效，版本一变就陈旧；
 * - 每包独立授权与数据：待确认请求按整个挂载集合列出与确认，状态目录按包分层；
 * - 卸载一个不影响另一个：只清受影响包的当轮事实、前缀与意图；
 * - 组合配置在壳自有设置档：activePack 是迁移来源与回滚路径，坏档 fail-closed。
 *
 * 包内声明用真实 pack 文件走完整的加载与校验；组合经面板 RPC 保存（签名落盘）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { ToolOutcome } from 'cortico/core/types.ts';
import type { CompositionDocument } from 'humanlike-playbook-schema';
import { sessionScope } from '../src/index.ts';
import { RecordIntegrity } from '../src/integrity.ts';
import { resolveComposition, writeComposition } from '../src/packs/composition.ts';
import type { HumanlikeRemakeSection } from '../src/config.ts';
import { packHarness, type PackHarness } from './helpers/pack-harness.ts';
import { writeSettings, type GrantSeed } from './helpers/grants.ts';
import { tempDir, writePack, type ModuleFixture, type PackFixture } from './helpers/pack.ts';
import { callExec, callList, isFailed, textOf, tool, ask } from './helpers/world.ts';

const A = 'pack-alpha';
const B = 'pack-beta';
const SESSION = 'sess-1';

interface CompositionHarness extends PackHarness {
  readonly packsRoot: string;
  readonly panel: (method: string, args?: unknown[]) => Promise<unknown>;
  readonly compositionPath: string;
}

interface HarnessOptions {
  readonly composition?: CompositionDocument;
  /** 是否写出各包（false 模拟包缺失）。 */
  readonly packs?: { readonly a?: boolean; readonly b?: boolean };
  readonly grants?: readonly GrantSeed[];
  readonly packA?: PackFixture;
  readonly packB?: PackFixture;
  readonly cfg?: Partial<HumanlikeRemakeSection>;
}

/** 一个纯提示词 + 一个只读工具的模块。 */
const readModule = (id: string, prompt: string): ModuleFixture => ({
  id,
  when: ['always'],
  inject: ['static_prefix', 'tool_receipt'],
  tools: [{ id: `read_${id}` }],
  prompt,
});

/** 一个带声明式状态与 B 级写工具的模块（数据落在 state/<包>/<模块>）。 */
const stateModule = (id: string): ModuleFixture => ({
  id,
  when: ['always'],
  inject: ['tool_receipt'],
  state: [{ name: 'energy', type: 'number', default: 1, min: 0, max: 100, scope: ['session'] }],
  tools: [
    {
      id: `charge_${id}`,
      permissions: [`state.write.${id}`],
      actions: [{ type: 'increase', state: 'energy', by: 2 }],
      result: `${id} 精力 {{state.energy}}`,
    },
  ],
});

const packFixture = (
  id: string,
  version: string,
  modules: readonly ModuleFixture[],
): PackFixture => ({ id, version, modules });

const defaultPackA = (): PackFixture =>
  packFixture(A, '0.1.0', [
    readModule('alpha', 'A 的前缀正文。\n'),
    stateModule('alpha-state'),
  ]);

const defaultPackB = (): PackFixture =>
  packFixture(B, '0.2.0', [
    readModule('beta', 'B 的前缀正文。\n'),
    stateModule('beta-state'),
  ]);

const documentOf = (
  primary: string,
  extensions: CompositionDocument['extensions'] = [],
  overrides: CompositionDocument['overrides'] = [],
): CompositionDocument => ({ formatVersion: 1, primary, extensions, overrides });

async function compositionHarness(
  t: TestContext,
  options: HarnessOptions = {},
): Promise<CompositionHarness> {
  const cfg: HumanlikeRemakeSection = {
    enabled: true,
    activePack: A,
    packsRoot: '',
    ...options.cfg,
  };
  const h = await packHarness(t, {
    dataDirPrefix: 'composition-',
    botDirPrefix: 'composition-bot-',
    cfg,
    writeSettings: (path, now) => writeSettings(path, { grants: options.grants ?? [] }, now),
    start: false,
  });
  const packsRoot = join(h.dataDir, 'humanlike-remake', 'packs');
  if (options.packs?.a !== false) writePack(packsRoot, options.packA ?? defaultPackA());
  if (options.packs?.b !== false) writePack(packsRoot, options.packB ?? defaultPackB());
  await h.world.start(h.host);
  const invoke = h.world.webUi().invoke;
  assert.ok(invoke !== undefined, '壳没有面板 RPC');
  const panel = (method: string, args: unknown[] = []): Promise<unknown> =>
    invoke('authorization', method, args);
  if (options.composition !== undefined) {
    await panel('saveComposition', [options.composition]);
  }
  return {
    ...h,
    packsRoot,
    panel,
    compositionPath: join(h.dataDir, 'humanlike-remake', 'composition.json'),
  };
}

const grant = (packId: string, packVersion: string, toolId: string): GrantSeed => ({
  packId,
  packVersion,
  toolId,
  scope: sessionScope(SESSION),
  level: 'A',
});

/** 模块 id 各包不同、工具 id 相同：组合下两个包会列出同一个 toolId。 */
const sharedToolModule = (id: string, prompt: string): ModuleFixture => ({
  id,
  when: ['always'],
  inject: ['static_prefix', 'tool_receipt'],
  tools: [{ id: 'read_shared' }],
  prompt,
});

const execArgs = (
  packId: string,
  packVersion: string,
  moduleId: string,
  toolId: string,
  operationId: string,
  args: Record<string, unknown> = {},
): Record<string, unknown> => ({ operationId, packId, packVersion, moduleId, toolId, args });

interface PendingView {
  readonly id: string;
  readonly tool: { readonly pack: { readonly id: string; readonly version: string }; readonly toolId: string };
}

/** 待确认 → 面板确认 → 重新执行；返回第二次的结果。 */
async function authorizeAndExec(
  h: CompositionHarness,
  packId: string,
  packVersion: string,
  moduleId: string,
  toolId: string,
  operationId: string,
): Promise<string | ToolOutcome> {
  const first = await callExec(
    h.world,
    execArgs(packId, packVersion, moduleId, toolId, `${operationId}-ask`),
    SESSION,
  );
  const pending = (await h.panel('pending')) as PendingView[];
  const request = pending.find(
    (item) => item.tool.pack.id === packId && item.tool.toolId === toolId,
  );
  assert.ok(request, `没有 ${packId}/${toolId} 的待确认请求：${textOf(first)}`);
  await h.panel('confirm', [request.id]);
  return callExec(
    h.world,
    execArgs(packId, packVersion, moduleId, toolId, `${operationId}-do`),
    SESSION,
  );
}

const prefixOf = (h: CompositionHarness): string =>
  h.world.envPromptVars()?.['humanlike_static_prefix'] ?? '';

const snapshotOf = async (h: CompositionHarness): Promise<Record<string, unknown>> =>
  (await h.panel('composition')) as Record<string, unknown>;

/* ── 验收 1：两个包同时启用不互相污染 ─────────────────────────── */

test('两个包同时启用：前缀按槽位拼接、list 各自成段、exec 按包路由', async (t) => {
  const h = await compositionHarness(t, {
    composition: documentOf(A, [{ id: B, enabled: true }]),
    grants: [grant(A, '0.1.0', 'read_alpha'), grant(B, '0.2.0', 'read_beta')],
  });

  // 工具参数：包引用必须含包 id（可选，多包时用）。
  const execTool = tool(h.world, 'humanlike_exec');
  const properties = (execTool.parameters as { properties: Record<string, unknown> }).properties;
  assert.ok(Object.hasOwn(properties, 'packId'), 'humanlike_exec 必须声明 packId');

  // 两个包的前缀都在，顺序是 primary → extension。
  const prefix = prefixOf(h);
  const atA = prefix.indexOf('A 的前缀正文');
  const atB = prefix.indexOf('B 的前缀正文');
  assert.ok(atA >= 0 && atB >= 0, `两个包的前缀都应注入：${prefix}`);
  assert.ok(atA < atB, '前缀按槽位顺序拼接');

  const listed = textOf(await callList(h.world, SESSION));
  assert.match(listed, new RegExp(`包 ${A}@0\\.1\\.0`));
  assert.match(listed, new RegExp(`包 ${B}@0\\.2\\.0`));

  const alpha = await callExec(
    h.world,
    execArgs(A, '0.1.0', 'alpha', 'read_alpha', 'op-a', { term: '蓝灯' }),
    SESSION,
  );
  const beta = await callExec(
    h.world,
    execArgs(B, '0.2.0', 'beta', 'read_beta', 'op-b', { term: '蓝灯' }),
    SESSION,
  );
  assert.equal(isFailed(alpha), false, textOf(alpha));
  assert.equal(isFailed(beta), false, textOf(beta));

  // 单包可省略 packId：模块 id 在挂载集合里唯一时按模块反查。
  const auto = await callExec(
    h.world,
    { operationId: 'op-auto', packVersion: '0.2.0', moduleId: 'beta', toolId: 'read_beta', args: { term: '蓝灯' } },
    SESSION,
  );
  assert.equal(isFailed(auto), false, textOf(auto));

  // 包版本按选中的包核对：拿 A 的版本调 B 的模块必须拒绝。
  const wrongVersion = await callExec(
    h.world,
    execArgs(B, '0.1.0', 'beta', 'read_beta', 'op-bad'),
    SESSION,
  );
  assert.ok(isFailed(wrongVersion));
  assert.match(textOf(wrongVersion), /包版本不匹配/);
});

/* ── 验收 2：冲突有确定规则与说明 ──────────────────────────────── */

test('模块 id 冲突：先到先得，覆盖按包版本生效或陈旧', async (t) => {
  // 两个包都声明同名模块 alpha（都注入 static_prefix，正文不同）。
  const twinA = packFixture(A, '0.1.0', [readModule('alpha', 'A 的 alpha。\n')]);
  const twinB = packFixture(B, '0.2.0', [readModule('alpha', 'B 的 alpha。\n')]);
  const h = await compositionHarness(t, {
    packA: twinA,
    packB: twinB,
    composition: documentOf(A, [{ id: B, enabled: true }]),
    grants: [grant(A, '0.1.0', 'read_alpha'), grant(B, '0.2.0', 'read_alpha')],
  });

  // 先到先得：A 的模块挂载，B 的同名模块不挂载并给出说明。
  let prefix = prefixOf(h);
  assert.match(prefix, /A 的 alpha/);
  assert.doesNotMatch(prefix, /B 的 alpha/);
  let snapshot = await snapshotOf(h);
  assert.match((snapshot['lines'] as string[]).join('\n'), /模块不挂载：pack-beta\/alpha/);
  assert.match((snapshot['lines'] as string[]).join('\n'), /冲突 module-id alpha/);

  // 覆盖把胜者显式改成 B（绑定 B 的当前版本）。
  await h.panel('saveComposition', [
    documentOf(A, [{ id: B, enabled: true }], [
      { kind: 'module-id', key: 'alpha', packId: B, packVersion: '0.2.0', action: 'keep' },
    ]),
  ]);
  prefix = prefixOf(h);
  assert.match(prefix, /B 的 alpha/);
  assert.doesNotMatch(prefix, /A 的 alpha/);

  // B 升级后旧覆盖陈旧失效：回到先到先得，并明确提示重新确认。
  writePack(h.packsRoot, packFixture(B, '0.3.0', [readModule('alpha', 'B 的 alpha。\n')]));
  h.world.refresh();
  prefix = prefixOf(h);
  assert.match(prefix, /A 的 alpha/);
  assert.doesNotMatch(prefix, /B 的 alpha/);
  snapshot = await snapshotOf(h);
  assert.match((snapshot['lines'] as string[]).join('\n'), /stale/);

  // 同 id 双槽位在保存时就拒绝（共享校验器，一次报出）。
  await assert.rejects(
    h.panel('saveComposition', [documentOf(A, [{ id: A, enabled: true }])]),
    /C_DUP_PACK/,
  );
});

/* ── 验收 3：每包独立授权与数据 ────────────────────────────────── */

test('每包独立授权与数据：待确认按集合列出，状态目录按包分层', async (t) => {
  const h = await compositionHarness(t, {
    composition: documentOf(A, [{ id: B, enabled: true }]),
  });

  // 两个包的 B 级写工具各自登记待确认请求；列表同时给出两条，不只主包。
  await ask(h.host, '摸摸头？', {
    senderKey: 'private:u-1',
    sessionKey: SESSION,
    meta: { sender: { openid: 'u-1' } },
  });
  await callExec(h.world, execArgs(A, '0.1.0', 'alpha-state', 'charge_alpha-state', 'op-a-ask'), SESSION);
  await callExec(h.world, execArgs(B, '0.2.0', 'beta-state', 'charge_beta-state', 'op-b-ask'), SESSION);
  const pending = (await h.panel('pending')) as PendingView[];
  assert.ok(
    pending.some((item) => item.tool.pack.id === A) && pending.some((item) => item.tool.pack.id === B),
    `待确认应包含两个包：${pending.map((item) => item.tool.pack.id).join(',')}`,
  );

  // 逐个确认并执行：各自的数值从各自的默认值起算，互不叠加。
  const a = await authorizeAndExec(h, A, '0.1.0', 'alpha-state', 'charge_alpha-state', 'op-a');
  const b = await authorizeAndExec(h, B, '0.2.0', 'beta-state', 'charge_beta-state', 'op-b');
  assert.match(textOf(a), /alpha-state 精力 3/);
  assert.match(textOf(b), /beta-state 精力 3/, 'B 的写不叠加 A 的状态');

  // 数据落在各自的包命名空间。
  assert.ok(existsSync(join(h.stateRoot, A, 'alpha-state')));
  assert.ok(existsSync(join(h.stateRoot, B, 'beta-state')));
  assert.equal(existsSync(join(h.stateRoot, A, 'beta-state')), false);
  assert.equal(existsSync(join(h.stateRoot, B, 'alpha-state')), false);

  // 授权记录也按包 id + 版本分开。
  const grants = (await h.panel('grants')) as Array<{ tool: { pack: { id: string; version: string } } }>;
  const keys = grants.map((item) => `${item.tool.pack.id}@${item.tool.pack.version}`);
  assert.ok(keys.includes(`${A}@0.1.0`) && keys.includes(`${B}@0.2.0`), keys.join(','));
});

/* ── 验收 4：卸载一个不影响另一个 ──────────────────────────────── */

test('卸载一个不影响另一个：A 的前缀、授权与数据原样可用，B 的待确认作废', async (t) => {
  const h = await compositionHarness(t, {
    composition: documentOf(A, [{ id: B, enabled: true }]),
    grants: [grant(A, '0.1.0', 'read_alpha'), grant(B, '0.2.0', 'read_beta')],
  });
  assert.match(prefixOf(h), /B 的前缀正文/);

  // 先让 A 写一次状态、B 登记一条待确认请求。
  await ask(h.host, '摸摸头？', {
    senderKey: 'private:u-1',
    sessionKey: SESSION,
    meta: { sender: { openid: 'u-1' } },
  });
  const firstA = await authorizeAndExec(h, A, '0.1.0', 'alpha-state', 'charge_alpha-state', 'op-a1');
  assert.match(textOf(firstA), /alpha-state 精力 3/);
  const request = { pack: A, location: { kind: 'private', id: 'u-1' }, session: SESSION, subject: 'u-1' };
  const invokeRaw = h.world.webUi().invoke!;
  await callExec(h.world, execArgs(B, '0.2.0', 'beta-state', 'charge_beta-state', 'op-b-ask'), SESSION);
  const before = (await h.panel('pending')) as PendingView[];
  assert.ok(before.some((item) => item.tool.pack.id === B));

  await h.panel('saveComposition', [documentOf(A)]);

  const prefix = prefixOf(h);
  assert.match(prefix, /A 的前缀正文/);
  assert.doesNotMatch(prefix, /B 的前缀正文/);

  const listed = textOf(await callList(h.world, SESSION));
  assert.match(listed, new RegExp(`包 ${A}@0\\.1\\.0`));
  assert.doesNotMatch(listed, new RegExp(`包 ${B}@`));

  // B 的待确认不再列出（包已卸载）；A 的授权与数据不受影响。
  const after = (await h.panel('pending')) as PendingView[];
  assert.equal(after.some((item) => item.tool.pack.id === B), false);
  const stateView = (await invokeRaw('state', 'list', [{ module: 'alpha-state', scope: request }])) as {
    states: Array<{ name: string; value: unknown }>;
  };
  assert.equal(stateView.states.find((item) => item.name === 'energy')?.value, 3);
  assert.ok(existsSync(join(h.stateRoot, A, 'alpha-state')));

  const a = await callExec(h.world, execArgs(A, '0.1.0', 'alpha', 'read_alpha', 'op-keep-a', { term: '蓝灯' }), SESSION);
  assert.equal(isFailed(a), false, textOf(a));
  const b = await callExec(h.world, execArgs(B, '0.2.0', 'beta', 'read_beta', 'op-gone-b', { term: '蓝灯' }), SESSION);
  assert.ok(isFailed(b));
  assert.match(textOf(b), /包未挂载/);
});

/* ── 验收 5：有测试 + 迁移、坏档、双槽位、单包故障隔离 ─────────── */

test('迁移与回滚：没有组合档时 activePack 就是 primary，组合档存在时它以组合为准', async (t) => {
  const h = await compositionHarness(t, {});
  let snapshot = await snapshotOf(h);
  assert.equal(snapshot['source'], 'legacy');
  assert.equal((snapshot['document'] as CompositionDocument).primary, A);
  assert.deepEqual(snapshot['legacyActivePack'], A);

  // 组合档成为权威：改 activePack 不改变挂载（它只是回滚路径）。
  await h.panel('saveComposition', [documentOf(A, [{ id: B, enabled: true }])]);
  snapshot = await snapshotOf(h);
  assert.equal(snapshot['source'], 'file');
  assert.equal((snapshot['document'] as CompositionDocument).extensions.length, 1);

  // 显式回退：组合档改回 activePack 的单包组合。
  await h.panel('resetComposition');
  snapshot = await snapshotOf(h);
  assert.equal((snapshot['document'] as CompositionDocument).primary, A);
  assert.deepEqual((snapshot['document'] as CompositionDocument).extensions, []);
});

test('坏档 fail-closed：无签名或被改过都退回 activePack 单包，并给出修法与回退办法', async (t) => {
  const h = await compositionHarness(t, {
    composition: documentOf(A, [{ id: B, enabled: true }]),
    grants: [grant(A, '0.1.0', 'read_alpha'), grant(B, '0.2.0', 'read_beta')],
  });
  assert.match(prefixOf(h), /B 的前缀正文/);

  // 无 HMAC：整份拒绝，不部分应用。
  writeFileSync(h.compositionPath, JSON.stringify(documentOf(B, [{ id: A, enabled: true }])), 'utf8');
  h.world.refresh();
  let snapshot = await snapshotOf(h);
  assert.equal(snapshot['source'], 'fallback');
  assert.match(String(snapshot['error']), /HMAC/);
  assert.match(String(snapshot['advice']), /activePack/);
  assert.equal((snapshot['document'] as CompositionDocument).primary, A);
  let prefix = prefixOf(h);
  assert.match(prefix, /A 的前缀正文/);
  assert.doesNotMatch(prefix, /B 的前缀正文/);

  // 有签名但被改过：同样拒绝。
  await h.panel('saveComposition', [documentOf(A, [{ id: B, enabled: true }])]);
  const signed = JSON.parse(readFileSync(h.compositionPath, 'utf8')) as Record<string, unknown>;
  signed['primary'] = B;
  writeFileSync(h.compositionPath, JSON.stringify(signed), 'utf8');
  h.world.refresh();
  snapshot = await snapshotOf(h);
  assert.equal(snapshot['source'], 'fallback');
  assert.match(String(snapshot['error']), /签名不符/);
  prefix = prefixOf(h);
  assert.match(prefix, /A 的前缀正文/);
  assert.doesNotMatch(prefix, /B 的前缀正文/);
});

test('单包故障隔离：B 缺失时 A 照常挂载；B 修好后无需重启即加入', async (t) => {
  const h = await compositionHarness(t, {
    packs: { b: false },
    composition: documentOf(A, [{ id: B, enabled: true }]),
    grants: [grant(A, '0.1.0', 'read_alpha'), grant(B, '0.2.0', 'read_beta')],
  });

  let snapshot = await snapshotOf(h);
  const slots = snapshot['slots'] as Array<{ packId: string; status: string; reason?: string }>;
  assert.equal(slots.find((slot) => slot.packId === A)?.status, 'mounted');
  const failedB = slots.find((slot) => slot.packId === B);
  assert.equal(failedB?.status, 'failed');
  assert.ok(failedB?.reason !== undefined && failedB.reason !== '');

  // A 的前缀与 exec 不受影响；list 明确标出别的槽位未挂载。
  assert.match(prefixOf(h), /A 的前缀正文/);
  const listed = textOf(await callList(h.world, SESSION));
  assert.match(listed, new RegExp(`包 ${A}@0\\.1\\.0`));
  assert.match(listed, /其它槽位未挂载/);
  const a = await callExec(h.world, execArgs(A, '0.1.0', 'alpha', 'read_alpha', 'op-a', { term: '蓝灯' }), SESSION);
  assert.equal(isFailed(a), false, textOf(a));

  // 写出 B 再刷新：不动 A，也不重启。
  writePack(h.packsRoot, defaultPackB());
  h.world.refresh();
  snapshot = await snapshotOf(h);
  const after = (snapshot['slots'] as Array<{ packId: string; status: string }>).find(
    (slot) => slot.packId === B,
  );
  assert.equal(after?.status, 'mounted');
  assert.match(prefixOf(h), /B 的前缀正文/);
  assert.match(prefixOf(h), /A 的前缀正文/);
});


/* ── A 级授予记到工具自己的包上（审查 H13） ──────────────────── */

test('两个包同名工具：不给 packId 时拒绝，给了就记到那个包上', async (t) => {
  const h = await compositionHarness(t, {
    composition: documentOf(A, [{ id: B, enabled: true }]),
    // 模块 id 必须不同（同 id 先到先得），工具 id 故意相同：这正是同名工具的场景。
    packA: packFixture(A, '0.1.0', [sharedToolModule('alpha-shared', 'A 的前缀正文。\n')]),
    packB: packFixture(B, '0.2.0', [sharedToolModule('beta-shared', 'B 的前缀正文。\n')]),
  });
  await ask(h.host, '在吗', { senderKey: 'private:u-a', sessionKey: SESSION, meta: { sender: { openid: 'u-a' } } });

  // 同名工具在两个包里都有：不指明包就不能猜。
  await assert.rejects(
    () => h.panel('grant', [{ toolId: 'read_shared', sessionId: SESSION }]),
    /多个包/,
  );

  const granted = (await h.panel('grant', [
    { toolId: 'read_shared', packId: B, sessionId: SESSION },
  ])) as { granted: string; level: string };
  assert.equal(granted.level, 'A');
  assert.ok(granted.granted.includes(B), `授权键要记在 ${B} 上：${granted.granted}`);
  assert.ok(!granted.granted.includes(A), `不能记到主包 ${A} 上：${granted.granted}`);

  // B 的这个工具真的能用了；A 的同名工具仍未授权。
  const beta = await callExec(
    h.world,
    execArgs(B, '0.2.0', 'beta-shared', 'read_shared', 'op-h13-b', { term: '蓝灯' }),
    SESSION,
  );
  assert.equal(isFailed(beta), false, textOf(beta));
  const alpha = await callExec(
    h.world,
    execArgs(A, '0.1.0', 'alpha-shared', 'read_shared', 'op-h13-a', { term: '蓝灯' }),
    SESSION,
  );
  assert.equal(isFailed(alpha), true, 'A 的同名工具不该被 B 的授权带上');

  // 指定一个没有这个工具的包：明确拒绝，不退回主包。
  await assert.rejects(
    () => h.panel('grant', [{ toolId: 'read_shared', packId: 'pack-none', sessionId: SESSION }]),
    /没有工具/,
  );
});


/* ── 组合档路径守卫：父目录 junction 不能把写入带出数据目录（审查 M15） ── */

test('组合档路径逐级探真实路径：父目录 junction 指向外部时读写都拒（审查 M15）', (t) => {
  const dataDir = tempDir('composition-junction-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const outside = tempDir('composition-outside-');
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const link = join(dataDir, 'linked');
  try {
    symlinkSync(outside, link, 'junction');
  } catch {
    t.skip('本机不允许建 junction');
    return;
  }
  const integrity = new RecordIntegrity({ key: Buffer.alloc(32, 7), source: 'host-secret' });
  const document: CompositionDocument = { formatVersion: 1, primary: 'pack-alpha', extensions: [], overrides: [] };
  const resolved = resolveComposition({ dataDir, activePack: 'pack-alpha', compositionFile: 'linked/composition.json', integrity });
  assert.notEqual(resolved.source, 'file', '外部路径不能当成合法组合档读入');
  assert.match(resolved.error ?? '', /数据目录内/);
  assert.throws(
    () => writeComposition(dataDir, document, integrity, 'linked/composition.json'),
    /数据目录内/,
  );
  assert.equal(existsSync(join(outside, 'composition.json')), false, '外部目录里不该被写出文件');
});


test('模块开关写声明它的那个包：扩展的开关不落到主包（审查 M21）', async (t) => {
  const h = await compositionHarness(t, {
    composition: documentOf(A, [{ id: B, enabled: true }]),
    packA: {
      ...packFixture(A, '0.1.0', [{ ...readModule('alpha', 'A 的前缀正文。\n'), enabledBy: 'alpha.on' }]),
      panelKeys: ['alpha.on'],
    },
    packB: {
      ...packFixture(B, '0.2.0', [{ ...readModule('beta', 'B 的前缀正文。\n'), enabledBy: 'beta.on' }]),
      panelKeys: ['beta.on'],
    },
  });
  const listed = (await h.panel('modules')) as Array<{ key: string; enabled: boolean }>;
  assert.ok(listed.some((item) => item.key === 'beta.on'), '扩展的开关也要列出来');
  const done = (await h.panel('setModule', [{ key: 'beta.on', enabled: false }])) as { packId: string };
  assert.equal(done.packId, B);
  const settings = JSON.parse(
    readFileSync(join(h.dataDir, 'humanlike-remake', 'settings.json'), 'utf8'),
  ) as { modules?: Record<string, boolean> };
  assert.equal(settings.modules?.[`${B}/beta.on`], false, '写扩展包自己的键');
  assert.equal(settings.modules?.[`${A}/beta.on`], undefined, '不该写进主包');
});
