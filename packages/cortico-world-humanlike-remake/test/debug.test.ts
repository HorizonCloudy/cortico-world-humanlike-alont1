/**
 * 行为调试器在壳侧的外部行为（#56）：
 * - 挂载 / 跳过 / 依赖 / 授权 / 场景 / 时间各有正例与反例；
 * - 调试是零副作用：不改任何文件、不推事件、不登记授权、不 tick 时间规则；
 * - 输出有 maxDebugChars 硬上限并显式截断；
 * - 脱敏：不回显会话 id 与状态字符串值；
 * - 坏档 fail-closed，只报原因。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { ScopeDescriptor } from 'humanlike-playbook-schema';
import { moduleSwitchKey, sessionScope, TOOL_DEBUG } from '../src/index.ts';
import { DEBUG_TOOL_PARAMETERS } from '../src/debug.ts';
import { ManualClock } from './helpers/clock.ts';
import { writeSettings } from './helpers/grants.ts';
import { packHarness, type PackHarness } from './helpers/pack-harness.ts';
import { writePack } from './helpers/pack.ts';
import { ask, callContext, textOf, tool } from './helpers/world.ts';

const PACK = 'debug-pack';
const SESSION = 'sess-debug';
const GROUP_SESSION = 'group:g-1';
const SECRET_NOTE = 'secret-token-value';

const REQUEST: ScopeDescriptor = {
  pack: PACK,
  location: { kind: 'private', id: 'u-a' },
  session: SESSION,
  subject: 'u-a',
};

const scopeText = (): string => `pack:${PACK}/private:u-a/session:${SESSION}/subject:u-a`;

/** 目录快照：相对路径 → 内容 sha256；用来断言调试没有改任何文件。 */
function snapshotDir(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(root)) return out;
  for (const relative of readdirSync(root, { recursive: true }) as string[]) {
    const full = join(root, relative);
    if (!statSync(full).isFile()) continue;
    out[relative] = createHash('sha256').update(readFileSync(full)).digest('hex');
  }
  return out;
}

async function harness(
  t: TestContext,
  options: { readonly debugLimit?: number } = {},
): Promise<PackHarness> {
  const h = await packHarness(t, {
    dataDirPrefix: 'debug-data-',
    botDirPrefix: 'debug-bot-',
    cfg: { enabled: true, activePack: PACK, packsRoot: '' },
    clock: new ManualClock(new Date('2026-01-05T09:00:00Z')),
    writeSettings: (path, now) =>
      writeSettings(
        path,
        {
          // worker/read 是 A 级：有常驻授权。
          grants: [
            {
              packId: PACK,
              packVersion: '0.1.0',
              toolId: 'read',
              moduleId: 'worker',
              scope: sessionScope(SESSION),
              level: 'A',
            },
          ],
          // gated 模块被显式停用。
          modules: { [moduleSwitchKey(PACK, 'gated.module')]: false },
        },
        now,
      ),
  });
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), {
    id: PACK,
    modules: [
      { id: 'always-mod', when: ['always'], inject: ['static_prefix'], priority: 5, tools: [], ...(options.debugLimit === undefined ? {} : { toolLimits: { maxDebugChars: options.debugLimit } }) },
      { id: 'group-mod', when: ['scene_group'], inject: ['turn_event'], tools: [] },
      // 声明存在、但私聊回合不挂载：dep-mod 的依赖在运行期缺失。
      { id: 'never-there', when: ['scene_group'], inject: ['turn_event'], tools: [] },
      { id: 'dep-mod', when: ['always'], inject: ['turn_event'], requires: ['never-there'], tools: [] },
      { id: 'dep-ok', when: ['always'], inject: ['turn_event'], requires: ['always-mod'], tools: [] },
      { id: 'gated', when: ['always'], inject: ['turn_event'], enabledBy: 'gated.module', tools: [] },
      {
        id: 'worker',
        when: ['direct_request'],
        inject: ['tool_receipt'],
        state: [
          { name: 'energy', type: 'number', default: 50, min: 0, max: 100 },
          { name: 'note', type: 'string', default: 'calm' },
        ],
        rules: [
          {
            id: 'drain',
            when: { state: 'energy', op: 'gte', value: 60 },
            actions: [{ type: 'decrease', state: 'energy', by: 10 }],
          },
          { id: 'rest', when: 'quiet', actions: [{ type: 'set', state: 'note', value: 'calm' }] },
          {
            id: 'note-rule',
            when: { state: 'note', op: 'eq', value: 'calm' },
            actions: [{ type: 'set', state: 'note', value: 'calm' }],
          },
        ],
        timeRules: [
          { id: 'morning', every: 'daily', at: '08:00', text: '早安', action: 'contact' },
          { id: 'evening', every: 'daily', at: '20:00', text: '晚安', action: 'contact' },
          { id: 'cooldown', every: 'cooldown', minutes: 30, text: '歇一会', action: 'checkin' },
        ],
        tools: [
          { id: 'read', permissions: ['dictionary.read_current_session'] },
          // 时间规则的授权载体：声明 proactive 权限。
          { id: 'nudge', permissions: ['proactive.contact', 'dictionary.read_current_session'] },
        ],
      },
      {
        id: 'locked',
        when: ['always'],
        inject: ['tool_receipt'],
        tools: [{ id: 'write', permissions: ['state.write.locked', 'dictionary.read_current_session'] }],
      },
    ],
    panelKeys: ['gated.module'],
  });
  h.world.refresh();
  return h;
}

const callDebug = async (
  h: PackHarness,
  args: Record<string, unknown>,
  role: string = SESSION,
): Promise<string> => textOf(await tool(h.world, TOOL_DEBUG).handler(args, callContext(role)));

async function privateTurn(h: PackHarness): Promise<void> {
  await ask(h.host, '你好，在吗？', {
    senderKey: 'private:u-a',
    sessionKey: SESSION,
    meta: { sender: { openid: 'u-a' } },
  });
}

async function groupTurn(h: PackHarness): Promise<void> {
  await ask(h.host, '大家好', {
    senderKey: 'group:g-1',
    sessionKey: GROUP_SESSION,
    meta: { sender: { openid: 'u-b' } },
  });
}

test('调试：挂载、跳过与依赖各有正反例，且一个文件都不改', async (t) => {
  const h = await harness(t);
  await privateTurn(h);
  // 群聊会话里 group-mod 的触发树是正例。
  await groupTurn(h);
  const before = snapshotDir(h.dataDir);
  const pushed = h.host.pushed.length;
  const deferred = h.host.deferred.length;

  const plan = await callDebug(h, { kind: 'plan' });
  assert.match(plan, /- always-mod：挂载/);
  assert.match(plan, /- dep-ok：挂载/);
  assert.match(plan, /- group-mod：跳过（when_unmatched/);
  assert.match(plan, /- dep-mod：跳过（requires_unmet；缺依赖：never-there）/);
  assert.match(plan, /- gated：跳过（disabled/);

  const groupWhen = await callDebug(h, { kind: 'when', moduleId: 'group-mod' }, GROUP_SESSION);
  assert.match(groupWhen, /scene_group = true/);
  assert.match(groupWhen, /when = true/);
  // 私聊会话里是反例。
  const privateWhen = await callDebug(h, { kind: 'when', moduleId: 'group-mod' }, SESSION);
  assert.match(privateWhen, /scene_group = false/);
  assert.match(privateWhen, /when = false/);

  assert.deepEqual(snapshotDir(h.dataDir), before, '调试不写任何文件');
  assert.equal(h.host.pushed.length, pushed, '调试不推事件');
  assert.equal(h.host.deferred.length, deferred, '调试不排队附注');
});

test('调试：授权有正例与反例，只读台账不登记请求', async (t) => {
  const h = await harness(t);
  await privateTurn(h);
  const before = snapshotDir(h.dataDir);
  const invoke = h.world.webUi().invoke;
  assert.ok(invoke);
  const pendingBefore = (await invoke('authorization', 'pending', [])) as unknown[];

  const authorized = await callDebug(h, { kind: 'authorization', moduleId: 'worker' });
  assert.match(authorized, /结论：authorized/);
  assert.match(authorized, /✓ grant-present/);
  const rejected = await callDebug(h, { kind: 'authorization', moduleId: 'locked' });
  assert.match(rejected, /结论：rejected/);
  assert.match(rejected, /✗ grant-present/);
  assert.match(rejected, /下一步：/);

  const pendingAfter = (await invoke('authorization', 'pending', [])) as unknown[];
  assert.equal(pendingAfter.length, pendingBefore.length, '调试不登记待确认请求');
  assert.deepEqual(snapshotDir(h.dataDir), before);
});

test('调试：场景正反例走同一份 decideScope 步骤', async (t) => {
  const h = await harness(t);
  await privateTurn(h);
  const allowed = await callDebug(h, { kind: 'scope', moduleId: 'worker', scope: scopeText() });
  assert.match(allowed, /结论：放行/);
  assert.match(allowed, /✓ location\/location\.match/);
  const quiet = await callDebug(h, {
    kind: 'scope',
    moduleId: 'worker',
    scope: scopeText(),
    scene: 'quiet',
  });
  assert.match(quiet, /结论：拒绝（scene）/);
  assert.match(quiet, /✗ scene\/scene\.quiet/);
  // 他人主体：拒绝且标识脱敏（不出现在输出里）。
  const otherPerson = await callDebug(h, {
    kind: 'scope',
    moduleId: 'worker',
    scope: `pack:${PACK}/private:u-b/session:${SESSION}/subject:u-b`,
  });
  assert.match(otherPerson, /结论：拒绝（subject）/);
  assert.equal(otherPerson.includes('u-b'), false);
});

test('调试：规则正反例使用同一解释器，字符串值不回显', async (t) => {
  const h = await harness(t);
  await privateTurn(h);
  const invoke = h.world.webUi().invoke;
  assert.ok(invoke);
  await invoke('state', 'set', [{ module: 'worker', name: 'energy', value: 80, scope: REQUEST }]);
  await invoke('state', 'set', [{ module: 'worker', name: 'note', value: SECRET_NOTE, scope: REQUEST }]);

  const rules = await callDebug(h, { kind: 'rules', moduleId: 'worker' });
  assert.match(rules, /- drain：when = true/);
  assert.match(rules, /- rest：when = false/);
  assert.match(rules, /计划 change decrease energy/);
  assert.equal(rules.includes(SECRET_NOTE), false, '状态字符串值只给长度与哈希');
  assert.equal(rules.includes(SESSION), false, '会话 id 截断加哈希');
});

test('调试：时间到期有正反例，注入时钟且不 tick', async (t) => {
  const h = await harness(t);
  await privateTurn(h);
  const before = snapshotDir(h.dataDir);
  const at = '2026-01-06T09:00:00Z';
  const time = await callDebug(h, { kind: 'time', moduleId: 'worker', at });
  assert.match(time, new RegExp(`注入时刻：${new Date(at).toISOString()}`));
  assert.match(time, /- morning（每天 08:00）：到期/);
  assert.match(time, /- evening（每天 20:00）：未到期/);
  assert.deepEqual(snapshotDir(h.dataDir), before, '时间解释不写 occurrence');
});

test('调试：输出受 maxDebugChars 硬上限约束并显式截断', async (t) => {
  const h = await harness(t);
  await privateTurn(h);
  const capped = await callDebug(h, { kind: 'summary', maxChars: 80 });
  assert.ok(capped.length <= 80, `chars=${capped.length}`);
  assert.match(capped, /\[truncated: 输出超过 80 字符上限\]/);
});

test('调试：包只能降低 maxDebugChars', async (t) => {
  const h = await harness(t, { debugLimit: 100 });
  await privateTurn(h);
  const capped = await callDebug(h, { kind: 'summary' });
  assert.ok(capped.length <= 100, `chars=${capped.length}`);
  assert.match(capped, /\[truncated/);
});

test('调试参数面：humanlike_ 前缀，schema 不超过 4096 字节与 32 键', () => {
  assert.ok(TOOL_DEBUG.startsWith('humanlike_'), TOOL_DEBUG);
  const text = JSON.stringify(DEBUG_TOOL_PARAMETERS);
  assert.ok(Buffer.byteLength(text, 'utf8') <= 4096, `bytes=${Buffer.byteLength(text, 'utf8')}`);
  let keys = 0;
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    for (const [key, child] of Object.entries(value)) {
      keys += 1;
      void key;
      walk(child);
    }
  };
  walk(DEBUG_TOOL_PARAMETERS);
  assert.ok(keys <= 32, `keys=${keys}`);
});

test('调试：历史只在内存里，最多保留上限条', async (t) => {
  const h = await harness(t);
  await privateTurn(h);
  await callDebug(h, { kind: 'plan' });
  await callDebug(h, { kind: 'summary' });
  const history = await callDebug(h, { kind: 'history' });
  assert.match(history, /调试历史（只在内存，不落盘）/);
  assert.match(history, /plan/);
  assert.match(history, /summary/);
  assert.match(history, /输出哈希/);
});

test('调试：坏档 fail-closed，只报原因不回显数据', async (t) => {
  const h = await harness(t);
  await privateTurn(h);
  const file = join(h.stateRoot, PACK, 'worker', 'time-occurrences.json');
  mkdirSync(join(h.stateRoot, PACK, 'worker'), { recursive: true });
  writeFileSync(file, '{"version":1,"timezone":"UTC","occurrences":{"morning":{"ruleId":"morning"');
  const time = await callDebug(h, { kind: 'time', moduleId: 'worker', at: '2026-01-06T09:00:00Z' });
  assert.match(time, /occurrence 存档不可读（fail-closed，只报原因，不判定）/);
  assert.equal(time.includes('早安'), false, '规则文本不外显');
});

test('调试参数：未知键与非法值都拒绝', async (t) => {
  const h = await harness(t);
  assert.match(await callDebug(h, { kind: 'nope' }), /kind 必须是/);
  assert.match(await callDebug(h, { kind: 'plan', extra: 1 }), /未知参数：extra/);
  assert.match(await callDebug(h, { kind: 'scope', scope: 'not-a-scope' }), /scope 不合法/);
  assert.match(await callDebug(h, { kind: 'time', at: 'yesterday' }), /at 必须是 ISO 8601/);
  assert.match(await callDebug(h, { kind: 'plan', maxChars: 0 }), /maxChars 必须是正整数/);
  // 显式 null 不是「没给」：不能落回 summary（审查 L27）。
  assert.match(await callDebug(h, { kind: null }), /kind 必须是/);
});

test('调试：没有会话 id 时拒绝，不猜授权范围', async (t) => {
  const h = await harness(t);
  const text = await callDebug(h, { kind: 'plan' }, '');
  assert.match(text, /无法调试：没有当前会话 id/);
});


test('调试读状态按当轮会话判：别人的主体不回显值（审查 M44）', async (t) => {
  const h = await harness(t);
  await privateTurn(h);
  const invoke = h.world.webUi().invoke;
  assert.ok(invoke);
  const otherScope: ScopeDescriptor = {
    pack: PACK,
    location: { kind: 'private', id: 'u-b' },
    session: SESSION,
    subject: 'u-b',
  };
  await invoke('state', 'set', [{ module: 'worker', name: 'energy', value: 77, scope: otherScope }]);
  const shown = await callDebug(h, {
    kind: 'scope',
    moduleId: 'worker',
    scope: `pack:${PACK}/private:u-b/session:${SESSION}/subject:u-b`,
  });
  assert.match(shown, /可见 false/, `别人的主体不该显示成可见：${shown}`);
  assert.equal(shown.includes('77'), false, '别人的值不回显');
});
