/**
 * 隔离级别：选择持久化、阻断真的不跑、worker 运行且只拿到只读上下文、
 * 整张模块图的哈希复核、worker 不继承 env、子进程环境变量清洗
 * （权限模型不可用时明确跳过，不伪装成通过）。
 */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { WORKER_ISOLATION_NOTICE } from 'humanlike-playbook-schema';
import { fileManifest } from '../../humanlike-playbook-schema/src/files.ts';
import { resolveReviewedEntry, reviewedContext } from '../src/reviewed/entry.ts';
import { RecordIntegrity, resolveIntegrityKey } from '../src/integrity.ts';
import {
  IsolationStore,
  REVIEWED_LIMITS,
  REVIEWED_SUBPROCESS_BOOTSTRAP,
  REVIEWED_WORKER_BOOTSTRAP,
  runReviewed,
  sanitizedEnv,
} from '../src/reviewed/isolation.ts';
import { tempDir } from './helpers/pack.ts';

const MODULE = [
  'export async function run(context) {',
  "  return { keys: Object.keys(context), panel: context.panel, secret: process.env.HUMANLIKE_TEST_SECRET ?? null };",
  '}',
  '',
].join('\n');

function fixture(t: { after(fn: () => void): void }, source = MODULE) {
  const packDir = tempDir('isolation-pack-');
  const dataDir = tempDir('isolation-data-');
  t.after(() => {
    rmSync(packDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });
  mkdirSync(packDir, { recursive: true });
  writeFileSync(join(packDir, 'run.mjs'), source, 'utf8');
  const entry = resolveReviewedEntry(packDir, 'run.mjs');
  assert.equal(entry.ok, true, entry.ok ? '' : entry.reason);
  if (!entry.ok) throw new Error('夹具不合法');
  return {
    packDir,
    dataDir,
    entry: entry.entry,
    files: fileManifest([{ path: 'run.mjs', text: source }]),
  };
}

test('IsolationStore：按包 id + 哈希保存；换版本重新询问', (t) => {
  const dir = tempDir('isolation-store-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new IsolationStore(dir);
  assert.deepEqual(store.lookup('pack-a', 'h1'), { level: 'block', needsPrompt: true, changed: false });
  store.choose('pack-a', 'h1', 'subprocess');
  assert.deepEqual(store.lookup('pack-a', 'h1'), { level: 'subprocess', needsPrompt: false, changed: false });
  assert.deepEqual(store.lookup('pack-a', 'h2'), { level: 'block', needsPrompt: true, changed: true });
  assert.throws(() => store.choose('pack-a', 'h1', 'root' as never), /未知隔离级别/);
});

test('IsolationStore：签名不符时当作没选过（重新询问）', (t) => {
  const dir = tempDir('isolation-signed-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const integrity = new RecordIntegrity(resolveIntegrityKey({ dataDir: dir }));
  const store = new IsolationStore(dir, { integrity });
  store.choose('pack-a', 'h1', 'block');
  assert.deepEqual(store.lookup('pack-a', 'h1'), {
    level: 'block',
    needsPrompt: false,
    changed: false,
  });
  const file = JSON.parse(readFileSync(store.path, 'utf8')) as Record<string, any>;
  file['pack-a'].level = 'worker';
  writeFileSync(store.path, JSON.stringify(file));
  assert.deepEqual(store.lookup('pack-a', 'h1'), {
    level: 'block',
    needsPrompt: true,
    changed: false,
  });
});

test('runReviewed：阻断级别不加载代码', async (t) => {
  const f = fixture(t);
  const result = await runReviewed({
    level: 'block',
    entry: f.entry,
    packDir: f.packDir,
    files: f.files,
    context: reviewedContext({}),
  });
  assert.equal(result.ran, false);
  assert.match(result.reason, /不运行包内任何代码/);
});

test('runReviewed：worker 运行、只拿到 panel 上下文、读不到 secret', async (t) => {
  process.env.HUMANLIKE_TEST_SECRET = 'super-secret-value';
  t.after(() => {
    delete process.env.HUMANLIKE_TEST_SECRET;
  });
  const f = fixture(t);
  const result = await runReviewed({
    level: 'worker',
    entry: f.entry,
    packDir: f.packDir,
    files: f.files,
    context: reviewedContext({ 'scene.mode': 'daily' }),
  });
  assert.equal(result.ran, true, result.ran ? '' : result.reason);
  if (result.ran) {
    assert.deepEqual(result.output, {
      keys: ['panel'],
      panel: { 'scene.mode': 'daily' },
      // worker 不是安全边界，但 env 也不再整份继承：密钥类变量读不到。
      secret: null,
    });
    assert.ok(result.notice.includes('不隔离文件、网络、密钥'));
  }
  assert.equal(WORKER_ISOLATION_NOTICE.includes('不隔离文件、网络、密钥'), true);
  assert.doesNotMatch(REVIEWED_WORKER_BOOTSTRAP, /process\.env/);
  assert.doesNotMatch(REVIEWED_SUBPROCESS_BOOTSTRAP, /process\.env/);
});

test('runReviewed：模块图里的辅助文件也复核哈希；未声明或改过都拒绝', async (t) => {
  const source = "import { x } from './helper.mjs'\nexport async function run() { return x }\n";
  const helper = 'export const x = 1\n';
  const f = fixture(t, source);
  writeFileSync(join(f.packDir, 'helper.mjs'), helper, 'utf8');
  const entry = resolveReviewedEntry(f.packDir, 'run.mjs');
  assert.equal(entry.ok, true);
  if (!entry.ok) return;

  const onlyEntry = fileManifest([{ path: 'run.mjs', text: source }]);
  const undeclared = await runReviewed({
    level: 'worker',
    entry: entry.entry,
    packDir: f.packDir,
    files: onlyEntry,
    context: reviewedContext({}),
  });
  assert.equal(undeclared.ran, false);
  assert.match(undeclared.reason, /helper\.mjs.*不在包清单/);

  const complete = fileManifest([
    { path: 'run.mjs', text: source },
    { path: 'helper.mjs', text: helper },
  ]);
  const okRun = await runReviewed({
    level: 'worker',
    entry: entry.entry,
    packDir: f.packDir,
    files: complete,
    context: reviewedContext({}),
  });
  assert.equal(okRun.ran, true, okRun.ran ? '' : okRun.reason);

  // 审查后换掉辅助文件：清单没变，图内哈希对不上。
  writeFileSync(join(f.packDir, 'helper.mjs'), 'export const x = 2\n', 'utf8');
  const tampered = await runReviewed({
    level: 'worker',
    entry: entry.entry,
    packDir: f.packDir,
    files: complete,
    context: reviewedContext({}),
  });
  assert.equal(tampered.ran, false);
  assert.match(tampered.reason, /在审查后被改过/);
});

test('runReviewed：worker 超时被终止', async (t) => {
  const source = 'while (true) {}\n';
  const f = fixture(t, source);
  const entry = resolveReviewedEntry(f.packDir, 'run.mjs');
  assert.equal(entry.ok, true);
  if (!entry.ok) return;
  const result = await runReviewed({
    level: 'worker',
    entry: entry.entry,
    packDir: f.packDir,
    files: fileManifest([{ path: 'run.mjs', text: source }]),
    context: reviewedContext({}),
    timeoutMs: 300,
  });
  assert.equal(result.ran, false);
  assert.match(result.reason, /超时/);
});

test('runReviewed：子进程权限模型可用时，环境变量已清洗', async (t) => {
  process.env.HUMANLIKE_TEST_SECRET = 'super-secret-value';
  t.after(() => {
    delete process.env.HUMANLIKE_TEST_SECRET;
  });
  const f = fixture(t);
  const result = await runReviewed({
    level: 'subprocess',
    entry: f.entry,
    packDir: f.packDir,
    files: f.files,
    context: reviewedContext({ 'a.b': 1 }),
    timeoutMs: 8000,
  });
  if (!result.ran && /permission|unknown option|not allowed|权限/i.test(result.reason)) {
    t.diagnostic(`当前 Node 不支持该权限模型组合，跳过：${result.reason}`);
    return;
  }
  assert.equal(result.ran, true, result.ran ? '' : result.reason);
  if (!result.ran) return;
  assert.deepEqual(result.output, { keys: ['panel'], panel: { 'a.b': 1 }, secret: null });
  assert.match(result.notice, /不拦截网络/);
});

test('runReviewed：worker 输出超过上限被终止并按失败回执', async (t) => {
  const source = "export async function run() { return 'x'.repeat(2 * 1024 * 1024); }\n";
  const f = fixture(t, source);
  const entry = resolveReviewedEntry(f.packDir, 'run.mjs');
  assert.equal(entry.ok, true);
  if (!entry.ok) return;
  const result = await runReviewed({
    level: 'worker',
    entry: entry.entry,
    packDir: f.packDir,
    files: fileManifest([{ path: 'run.mjs', text: source }]),
    context: reviewedContext({}),
    timeoutMs: 8000,
  });
  assert.equal(result.ran, false);
  assert.match(result.reason, /输出超过上限/);
  assert.ok(REVIEWED_LIMITS.maxOutputBytes > 0);
});

test('runReviewed：worker 堆超过 resourceLimits 被终止', async (t) => {
  const source = [
    'export async function run() {',
    '  const held = [];',
    '  while (true) held.push(new Array(1_000_000).fill(1));',
    '}',
  ].join('\n');
  const f = fixture(t, source);
  const entry = resolveReviewedEntry(f.packDir, 'run.mjs');
  assert.equal(entry.ok, true);
  if (!entry.ok) return;
  const result = await runReviewed({
    level: 'worker',
    entry: entry.entry,
    packDir: f.packDir,
    files: fileManifest([{ path: 'run.mjs', text: source }]),
    context: reviewedContext({}),
    timeoutMs: 15000,
  });
  assert.equal(result.ran, false);
  assert.match(result.reason, /内存|heap|worker 错误|超时/i);
});

test('runReviewed：子进程 stdout 超过上限被终止', async (t) => {
  const source =
    "export async function run() { process.stdout.write('x'.repeat(2 * 1024 * 1024)); return 1; }\n";
  const f = fixture(t, source);
  const entry = resolveReviewedEntry(f.packDir, 'run.mjs');
  assert.equal(entry.ok, true);
  if (!entry.ok) return;
  const result = await runReviewed({
    level: 'subprocess',
    entry: entry.entry,
    packDir: f.packDir,
    files: fileManifest([{ path: 'run.mjs', text: source }]),
    context: reviewedContext({}),
    timeoutMs: 8000,
  });
  if (!result.ran && /permission|unknown option|not allowed|权限/i.test(result.reason)) {
    t.diagnostic(`当前 Node 不支持该权限模型组合，跳过：${result.reason}`);
    return;
  }
  assert.equal(result.ran, false);
  assert.match(result.reason, /输出超过上限/);
});

test('sanitizedEnv：白名单之外与像密钥的变量都不传', () => {
  const env = sanitizedEnv({
    PATH: '/bin',
    SystemRoot: 'C:\\Windows',
    TEMP: '/tmp',
    HUMANLIKE_TEST_SECRET: 'x',
    OPENAI_API_KEY: 'y',
    AWS_SESSION_TOKEN: 'z',
    HOME: '/home/u',
  });
  assert.deepEqual(env, { PATH: '/bin', SystemRoot: 'C:\\Windows', TEMP: '/tmp' });
});

test('runReviewed：启动前已取消 → 不启动，cancelledBeforeStart', async (t) => {
  const source = 'export function run() { return "RAN"; }\n';
  const f = fixture(t, source);
  const controller = new AbortController();
  controller.abort();
  const result = await runReviewed({
    level: 'worker',
    entry: f.entry,
    packDir: f.packDir,
    files: f.files,
    context: reviewedContext({}),
    signal: controller.signal,
  });
  assert.equal(result.ran, false);
  if (result.ran) return;
  assert.equal(result.cancelledBeforeStart, true);
  assert.match(result.reason, /调用已取消/);
  assert.match(result.reason, /未启动/);
});

test('runReviewed：运行中宿主中止 → 立即终止并返回取消，不等到超时、不交付迟到输出', async (t) => {
  const source = 'export async function run() { await new Promise((r) => setTimeout(r, 5000)); return "LATE_OUTPUT"; }\n';
  const f = fixture(t, source);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 150);
  const started = Date.now();
  const result = await runReviewed({
    level: 'worker',
    entry: f.entry,
    packDir: f.packDir,
    files: f.files,
    context: reviewedContext({}),
    timeoutMs: 8000,
    signal: controller.signal,
  });
  clearTimeout(timer);
  assert.equal(result.ran, false);
  if (result.ran) return;
  assert.match(result.reason, /调用已取消（宿主中止）/);
  assert.ok(Date.now() - started < 3000, `应在中止后立即返回，实际 ${Date.now() - started}ms`);
  assert.equal('output' in result, false);
});
