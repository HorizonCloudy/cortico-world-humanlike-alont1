/**
 * 凭据面板字段（#124）：凭据仓、设置视图、面板写入与 pack.run 的 B 级交付。
 * 只在模拟宿主的临时数据目录里操作，不接网络和真实用户。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PACK_IMPLEMENTATION, TOOL_HARD_LIMITS } from 'humanlike-playbook-schema';
import { CredentialStore, deriveCredentialKey } from '../src/credentials.ts';
import { RecordIntegrity, resolveIntegrityKey } from '../src/integrity.ts';
import { readPackDirectory } from '../src/index.ts';
import { HumanlikeRemakeWorld } from '../src/world.ts';
import { contentHashOf } from '../src/reviewed/manifest.ts';
import { packCodeToolImplementation } from '../src/reviewed/pack-tool.ts';
import { resolveReviewedEntry } from '../src/reviewed/entry.ts';
import { SESSION_A, askPrivate, invokePanel } from './helpers/default-pack.ts';
import { packHarness, type PackHarness } from './helpers/pack-harness.ts';
import { writePack } from './helpers/pack.ts';
import { ask, callExec, isFailed, PACKAGE_DIR, textOf } from './helpers/world.ts';

const PACK = 'cred-pack';
const VERSION = '0.1.0';
const MODULE = 'agent';
const OTHER_MODULE = 'plain';
const CODE_FILE = 'modules/agent/run.mjs';
const OTHER_CODE_FILE = 'modules/plain/run.mjs';
const CRED_KEY = 'agent.apiKey';
const SECRET = 'sk-test-98765';

const CODE = [
  'export async function run(context) {',
  '  // 启用检查：如实报告上下文键（slice 1 里启用运行不交付凭据）。',
  '  if (context.tool === undefined) {',
  '    return { keys: Object.keys(context) };',
  '  }',
  '  if (context.tool === "inspect_cred") {',
  '    return JSON.stringify({',
  '      keys: Object.keys(context),',
  '      hasCredential: "credential" in context,',
  '      credKeys: context.credential ? Object.keys(context.credential) : [],',
  '      valueMatches: context.credential ? context.credential["agent.apiKey"] === "sk-test-98765" : false,',
  '      inPanel: context.panel["agent.apiKey"] === undefined ? false : true,',
  '      frozenCred: context.credential ? Object.isFrozen(context.credential) : null,',
  '    });',
  '  }',
  '  if (context.tool === "echo_cred") {',
  '    // 故意把凭据明文回进输出：壳必须在回执里脱敏（#75 不进回执）。',
  '    return "echo=" + (context.credential ? context.credential["agent.apiKey"] : null);',
  '  }',
  '  return "unknown-tool";',
  '}',
].join('\n');

const OTHER_CODE = [
  'export async function run(context) {',
  '  if (context.tool === undefined) return { keys: Object.keys(context) };',
  '  return JSON.stringify({ hasCredential: "credential" in context });',
  '}',
].join('\n');

function packSpec() {
  return {
    id: PACK,
    version: VERSION,
    credentialKeys: [CRED_KEY],
    code: { [CODE_FILE]: CODE, [OTHER_CODE_FILE]: OTHER_CODE },
    modules: [
      {
        id: MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        credentials: [CRED_KEY],
        code: CODE_FILE,
        tools: [
          { id: 'inspect_cred', implementation: PACK_IMPLEMENTATION, permissions: ['credential.read.agent'] },
          { id: 'echo_cred', implementation: PACK_IMPLEMENTATION, permissions: ['credential.read.agent'] },
          { id: 'no_cred_perm', implementation: PACK_IMPLEMENTATION, permissions: ['session.read.agent'] },
        ],
      },
      {
        id: OTHER_MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        code: OTHER_CODE_FILE,
        tools: [{ id: 'inspect_other', implementation: PACK_IMPLEMENTATION, permissions: [] }],
      },
    ],
  };
}

async function credHarness(t: TestContext): Promise<PackHarness> {
  const h = await packHarness(t, {
    dataDirPrefix: 'cred-',
    botDirPrefix: 'cred-bot-',
    cfg: { enabled: true, activePack: PACK, packsRoot: '' },
    writeSettings: () => {},
    start: false,
  });
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), packSpec());
  h.world.refresh();
  await h.world.start(h.host);
  await askPrivate(h, '你好呀');
  const packDir = join(h.dataDir, 'humanlike-remake', 'packs', PACK);
  const hash = contentHashOf(readPackDirectory(packDir));
  await invokePanel(h, 'setIsolation', [{ packId: PACK, hash, level: 'worker' }]);
  return h;
}

let opSeq = 0;
function execTool(h: PackHarness, moduleId: string, toolId: string, args: Record<string, unknown> = {}) {
  opSeq += 1;
  return callExec(
    h.world,
    { operationId: `cred-${opSeq}`, packVersion: VERSION, moduleId, toolId, args: { ...args, nonce: opSeq } },
    SESSION_A,
  );
}

async function confirmPending(h: PackHarness, toolId: string): Promise<void> {
  const pending = (await invokePanel(h, 'pending')) as Array<{ id: string; tool: { toolId: string }; status: string }>;
  const req = pending.find((item) => item.tool.toolId === toolId && item.status === 'pending');
  assert.ok(req !== undefined, `应有 ${toolId} 的待确认请求，实际：${JSON.stringify(pending)}`);
  await invokePanel(h, 'confirm', [req.id]);
}

/** 走完 B 级与 C 级两次确认，直到工具真正运行。 */
async function runWithGrants(h: PackHarness, toolId: string, moduleId = MODULE): Promise<string> {
  for (let i = 0; i <= 3; i++) {
    const result = await execTool(h, moduleId, toolId);
    if (!isFailed(result) || i === 3) return textOf(result);
    await confirmPending(h, toolId);
  }
  assert.fail('确认次数超出预期');
}

test('凭据仓：往返加解密、篡改拒读、清除、整仓签名', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cred-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const resolved = resolveIntegrityKey({ dataDir: dir });
  const store = new CredentialStore({
    dataDir: dir,
    key: deriveCredentialKey(resolved.key, resolved.source),
    integrity: new RecordIntegrity(resolved),
  });
  assert.equal(store.configured('p1', CRED_KEY), false, '初始未配置');
  assert.equal(store.get('p1', CRED_KEY), undefined);

  assert.equal(store.set('p1', CRED_KEY, SECRET), false, '首次配置没有旧值');
  assert.equal(store.set('p1', CRED_KEY, SECRET), false, '同值重存没有替换旧值');
  assert.equal(store.set('p1', CRED_KEY, 'synthetic-replacement'), true);
  assert.equal(store.set('p1', CRED_KEY, SECRET), true);
  assert.equal(store.get('p1', CRED_KEY), SECRET);
  assert.equal(store.configured('p1', CRED_KEY), true);
  assert.deepEqual(store.configuredKeys('p1'), { [CRED_KEY]: true });

  // 凭据文件不该有明文；里面是密文。
  const raw = readFileSync(store.path, 'utf8');
  assert.ok(!raw.includes(SECRET), '凭据文件不得含明文');

  // 篡改密文：解密失败按未配置处理（fail-closed），不崩。
  const tampered = raw.replace(/"cipher":\s*"([^"]+)"/, (_m, g1) => `"cipher": "${g1.slice(0, -4)}AAAA"`);
  writeFileSync(store.path, tampered, 'utf8');
  assert.equal(store.get('p1', CRED_KEY), undefined, '篡改后拒读');
  // 整仓签名不符 → 整仓 fail-closed：后续任何读写都拒绝（宁可不认，不让改过的文件冒充配置）。
  assert.equal(store.configured('p1', CRED_KEY), false, '签名不符时整仓拒认');
  assert.throws(() => store.set('p1', CRED_KEY, 'x'), /签名不符/, '篡改后拒绝写入');
  assert.throws(() => store.clear('p1', CRED_KEY), /签名不符/, '篡改后拒绝清除');

  // 恢复干净文件后清除流程正常。
  rmSync(store.path, { force: true });
  store.set('p1', CRED_KEY, SECRET);
  store.clear('p1', CRED_KEY);
  assert.equal(store.get('p1', CRED_KEY), undefined);
  assert.equal(store.configured('p1', CRED_KEY), false);
  assert.equal(store.clear('p1', CRED_KEY), false, '重复清除返回 false');
});

test('面板填写凭据：设置视图只给是否已配置，settings.json 无明文', async (t) => {
  const h = await credHarness(t);

  const views0 = (await invokePanel(h, 'settingsViews', [])) as Array<{
    fieldSchema: { type: string };
    credentialConfigured?: boolean;
    effectiveValue: unknown;
    defaultValue: unknown;
  }>;
  const credView0 = views0.find((v) => v.fieldSchema.type === 'credential');
  assert.ok(credView0 !== undefined, `设置视图应有凭据字段：${JSON.stringify(views0.map((v) => v.fieldSchema.type))}`);
  assert.equal(credView0.credentialConfigured, false, '初始未配置');
  assert.equal(credView0.effectiveValue, null, '视图不回显值');
  assert.equal(credView0.defaultValue, null, '凭据没有默认值');

  const saved = (await invokePanel(h, 'setCredential', [{ key: CRED_KEY, value: SECRET }])) as {
    configured: boolean;
  };
  assert.equal(saved.configured, true);

  // settings.json 无明文（还没写过面板设置时文件可能不存在）。
  const settingsPath = join(h.dataDir, 'humanlike-remake', 'settings.json');
  const settingsRaw = existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : '';
  assert.ok(!settingsRaw.includes(SECRET), 'settings.json 不得含凭据明文');

  const views1 = (await invokePanel(h, 'settingsViews', [])) as Array<{
    fieldSchema: { type: string };
    credentialConfigured?: boolean;
    effectiveValue: unknown;
    source: string;
  }>;
  const credView1 = views1.find((v) => v.fieldSchema.type === 'credential')!;
  assert.equal(credView1.credentialConfigured, true, '填写后已配置');
  assert.equal(credView1.source, 'user', '配置状态算 user 来源');
  assert.ok(!JSON.stringify(views1).includes(SECRET), '视图全文不含明文');

  const cleared = (await invokePanel(h, 'clearCredential', [{ key: CRED_KEY }])) as { configured: boolean };
  assert.equal(cleared.configured, false);
  const views2 = (await invokePanel(h, 'settingsViews', [])) as Array<{
    fieldSchema: { type: string };
    credentialConfigured?: boolean;
  }>;
  assert.equal(views2.find((v) => v.fieldSchema.type === 'credential')?.credentialConfigured, false);
});

test('pack.run：B 级授权后经 context.credential 交付；未授权确定失败；别的模块拿不到', async (t) => {
  const h = await credHarness(t);

  // 先在面板配置凭据（值只进凭据仓）。
  const saved = (await invokePanel(h, 'setCredential', [{ key: CRED_KEY, value: SECRET }])) as {
    configured: boolean;
  };
  assert.equal(saved.configured, true);

  // 0. 启用时那一次运行（无 tool）：slice 1 不交付凭据——启用运行拿不到密钥。
  //    启用运行在 world.start 时已跑（isolation worker），这里只核对工具调用路径。

  // 1. 声明了 credential.read 的工具：走完 C 级运行确认后，凭据随上下文交付。
  //    （pack.run 的实现注册权限为空 → 运行代码本身判 C 每次确认；凭据可用性按
  //    绑定权限 credential.read.<模块> 与本次调用级别共同判定。）
  const ok = await runWithGrants(h, 'inspect_cred');
  // 回执正文 = 模块详细正文（prompt）+ 工具输出：取正文里第一段 JSON 解析。
  const json = ok.slice(ok.indexOf('{'));
  if (!json.trim().startsWith('{')) throw new Error('RAW: ' + ok);
  const payload = JSON.parse(json) as {
    keys: string[];
    hasCredential: boolean;
    credKeys: string[];
    valueMatches: boolean;
    inPanel: boolean;
    frozenCred: boolean | null;
  };
  assert.equal(payload.hasCredential, true, '授权后 context 有 credential 键');
  assert.deepEqual(payload.credKeys, [CRED_KEY]);
  assert.equal(payload.valueMatches, true, '凭据明文交给声明模块');
  assert.equal(payload.inPanel, false, '凭据不混进 panel');
  assert.equal(payload.frozenCred, true, 'credential 深冻结');
  assert.ok(!payload.keys.includes('secret') && !payload.keys.includes('env'), '没有 secret/env 键');

  // 1b. 模块故意把凭据明文回进输出：壳在回执里脱敏，receipts.json 不落明文（#75）。
  const echoed = await runWithGrants(h, 'echo_cred');
  assert.ok(!echoed.includes(SECRET), `回执不得含凭据明文：${echoed}`);
  assert.match(echoed, /凭据已隐藏/, echoed);
  const receiptsPath = join(h.dataDir, 'humanlike-remake', 'receipts.json');
  if (existsSync(receiptsPath)) {
    assert.ok(!readFileSync(receiptsPath, 'utf8').includes(SECRET), 'receipts.json 不得含凭据明文');
  }

  // 2. 没声明 credential.read 的工具：C 级确认后 preflight 仍拒绝（确定失败，令牌保留）。
  const d1 = await execTool(h, MODULE, 'no_cred_perm');
  assert.ok(isFailed(d1), '未授权第一次应失败');
  await confirmPending(h, 'no_cred_perm');
  const denied = await execTool(h, MODULE, 'no_cred_perm');
  assert.match(textOf(denied), /credential\.read\.agent/, textOf(denied));

  // 3. 别的模块（没有 credentials 绑定）：context 没有 credential 键。
  const other = await runWithGrants(h, 'inspect_other', OTHER_MODULE);
  const otherJson = other.slice(other.indexOf('{'));
  const otherPayload = JSON.parse(otherJson) as { hasCredential: boolean };
  assert.equal(otherPayload.hasCredential, false, '未绑定凭据的模块拿不到 credential');

  // 4. 回执与设置视图不含凭据明文之外的意外泄露：面板全文再次核对。
  const views = (await invokePanel(h, 'settingsViews', [])) as Array<unknown>;
  assert.ok(!JSON.stringify(views).includes('sk-test-'), '设置视图不含密钥前缀明文');
});

test('常驻凭据脱敏范围（#159 P1）：回执脱敏用该包全部已配置凭据，不只本次获准键', async (t) => {
  const packDir = mkdtempSync(join(tmpdir(), 'cred-redact-'));
  t.after(() => rmSync(packDir, { recursive: true, force: true }));
  writeFileSync(join(packDir, 'run.mjs'), 'export async function run() { return "unused"; }', 'utf8');
  const resolved = resolveReviewedEntry(packDir, 'run.mjs', { kind: 'code' });
  if (!resolved.ok) throw new Error(resolved.reason);

  const OTHER_SECRET = 'sk-other-key-999';
  const replacement = 'synthetic-next-value';
  let current = SECRET;
  let fail = false;
  const impl = packCodeToolImplementation({
    toolId: 'echo',
    description: '单元测试',
    packDir,
    codeFile: 'run.mjs',
    files: [{ path: resolved.entry.rel, sha256: resolved.entry.sha256, kind: resolved.entry.kind, size: 45 }],
    panel: {},
    credential: {
      // 本次只获准 CRED_KEY；常驻内存里可能留存包内其它凭据（跨会话保留）。
      keys: [CRED_KEY],
      allowed: true,
      reason: '',
      read: () => ({ [CRED_KEY]: SECRET }),
      redactValues: () => ({ [CRED_KEY]: current, 'agent.other': OTHER_SECRET }),
    },
    limits: { ...TOOL_HARD_LIMITS },
    timeout: { userMs: 10_000 },
    isolation: () => ({ level: 'worker', needsPrompt: false, changed: false }),
    runner: async () => {
      // 调用启动后、结果返回前换值。输出中的旧值、新值和另一个键都必须隐藏。
      current = replacement;
      const output = `a=${SECRET} b=${OTHER_SECRET} c=${current}`;
      return fail ? { ran: false, reason: output, notice: '' } : { ran: true, output, notice: '' };
    },
  });
  const run = () => impl.run({}, {
    store: undefined as never,
    sessionId: 'unit-test',
    senderKeys: new Set<string>(),
    speakerIds: new Set<string>(),
    triggers: new Set<string>(),
  });
  const result = await run();
  const text = typeof result === 'string' ? result : JSON.stringify(result);
  assert.ok(!text.includes(OTHER_SECRET), '非获准凭据也要被脱敏');
  assert.match(text, /凭据已隐藏/);
  assert.ok(!text.includes(SECRET), '运行期间被替换的凭据仍要脱敏');
  assert.ok(!text.includes(replacement), '回执生成时仍配置的凭据也要脱敏');

  current = SECRET;
  fail = true;
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof Error && error.name === 'IndeterminateExecutionError');
    assert.ok(![SECRET, OTHER_SECRET, replacement].some((value) => error.message.includes(value)));
    assert.ok(error.message.includes('凭据已隐藏'));
    return true;
  });
});
