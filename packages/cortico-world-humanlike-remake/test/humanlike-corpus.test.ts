/**
 * humanlike-corpus 家族包的壳内测试（#20）：
 * - 共享校验器：一个模块、面板可停用、九个工具、模块默认关闭；
 * - 四种导入源各一条（本地、网址、粘贴、FFA），网址用假 fetch；
 * - 导入不把原文写进安装目录（packageDir 树逐字节不变）；
 * - -scene 四个预设各一条；
 * - BM25 召回命中与未命中、统计只返回派生值、梗词候选（空库与无匹配分开）；
 * - 内网/localhost/非 http(s)/解析到内网的域名被拒，IPv4 映射 IPv6 不绕过，
 *   重定向逐跳复核，字节上限（声明与实际），非 2xx 不重试，跳转次数用尽；
 * - 中止：调用前已中止不发请求，text() 与 abort 赛跑；
 * - 私人原话不外发（含 URL 编码与双层编码）；
 * - 按来源删除后不可检索、导出不含已删内容、保留期清理、版本不符拒绝覆盖；
 * - 导入者作用域：导出/删除只作用于自己导入的部分；
 * - 面板 RPC：快照、场景/保留期/预算、维护；
 * - 零模型（modelFacts 一碰就抛）与默认零网络。
 * 全部合成数据与假宿主：不涉及真实用户、不联网、不读本机。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { panelDefaults, validatePack } from 'humanlike-playbook-schema';
import { readPackDirectory } from '../src/loader.ts';
import { IMPLEMENTATION_INFOS } from '../src/registry.ts';
import type { FetchPort, FetchResponseLike } from '../src/registry.ts';
import {
  FETCH_MAX_BYTES,
  MAX_IMPORT_BYTES,
  PARAGRAPH_TITLE_MAX,
  SOURCE_LABEL_MAX,
  SOURCE_ORIGIN_MAX,
  type CorpusData,
} from '../src/implementations/corpus/types.ts';
import { DAY_MS } from '../src/implementations/shared.ts';
import { CORPUS_DEFAULTS } from '../src/implementations/corpus/settings.ts';
import { assertSafeTarget, fetchCorpusUrl } from '../src/implementations/corpus/url.ts';
import { mineTerms } from '../src/implementations/corpus/terms.ts';
import { parseFfaBundle } from '../src/implementations/corpus/ffa.ts';
import { readLocalText } from '../src/implementations/corpus/local.ts';
import { corpusInScope, deleteAll, ownsSource } from '../src/implementations/corpus/store.ts';
import type { ModuleScope } from '../src/implementations/scope-bridge.ts';
import { splitParagraphs } from '../src/implementations/corpus/text.ts';
import { styleStatsOf } from '../src/implementations/corpus/style.ts';
import { isPrivateAddress } from '../src/net/address.ts';
import {
  CORPUS_GROUP_SESSION,
  CORPUS_MODULE_ID,
  CORPUS_PACK_DIR,
  CORPUS_PACK_ID,
  CORPUS_PACK_VERSION,
  CORPUS_SENDER_A,
  CORPUS_SESSION_A,
  corpusAsk,
  corpusAskGroup,
  corpusAskPrivate,
  corpusAuthorizeAndExec,
  corpusExec,
  corpusHarness,
  corpusInvokePanel,
  makeCorpusFetch,
  okResponse,
  type CorpusHarness,
} from './helpers/corpus-pack.ts';
import { isFailed, textOf, PACKAGE_DIR } from './helpers/world.ts';
import { stableJson } from '../src/util.ts';

const statePath = (h: CorpusHarness): string =>
  join(h.stateRoot, CORPUS_PACK_ID, 'corpus', 'index.json');

const stored = (h: CorpusHarness): CorpusData =>
  JSON.parse(readFileSync(statePath(h), 'utf8')) as CorpusData;

/** 安装目录的逐文件内容摘要：导入绝不能写这里。 */
function treeOf(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        out.set(relative(root, full), createHash('sha256').update(readFileSync(full)).digest('hex'));
      }
    }
  };
  walk(root);
  return out;
}

/** 临时文件目录：仓外、随用例清理。 */
function tempDir(t: TestContext, prefix = 'corpus-local-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 写一份手造的旧档（绕过工具，直接落到模块状态路径）。 */
function writeArchive(h: CorpusHarness, archive: unknown): void {
  const path = statePath(h);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(archive));
}

const redirect = (status: number, location: string): FetchResponseLike => ({
  ok: false,
  status,
  headers: { get: (name) => (name.toLowerCase() === 'location' ? location : null) },
  text: async () => '',
});

const failure = (status: number): FetchResponseLike => ({
  ok: false,
  status,
  headers: { get: () => null },
  text: async () => '',
});

const TOOL_IDS = [
  'corpus_export',
  'corpus_forget',
  'corpus_import_ffa',
  'corpus_import_local',
  'corpus_import_paste',
  'corpus_import_url',
  'corpus_recall',
  'corpus_stats',
  'corpus_terms',
];

/* ── 包声明 ─────────────────────────────────────────────────── */

test('语料家族包通过共享校验器：一个模块、面板可停用、九个工具、默认关闭', () => {
  const files = readPackDirectory(CORPUS_PACK_DIR);
  const result = validatePack({ files }, { implementations: IMPLEMENTATION_INFOS });
  assert.equal(
    result.ok,
    true,
    result.ok ? '' : result.issues.map((issue) => `${issue.code} ${issue.message}`).join('\n'),
  );
  if (!result.ok) return;
  assert.equal(result.playbook.id, CORPUS_PACK_ID);
  assert.equal(result.playbook.panel, 'panel/fields.yaml');
  assert.equal(result.playbook.tests, 'tests/cases.yaml');
  assert.deepEqual(result.modules.map((module) => module.id), ['corpus']);
  const module = result.modules[0]!;
  assert.equal(module.enabledBy, 'corpus.enabled');
  assert.deepEqual([...module.inject].sort(), ['tool_receipt', 'turn_event']);
  assert.deepEqual(module.tools.map((tool) => tool.id).sort(), TOOL_IDS);
  // 四种导入都写状态：权限口径与共享实现表一致（module.yaml 同步）。
  for (const tool of module.tools) {
    if (!tool.id.startsWith('corpus_import_')) continue;
    assert.ok(tool.permissions.includes('state.write.corpus'), `${tool.id} 缺少 state.write.corpus`);
  }
  // 模块默认关闭：面板声明的 default 是 false，不是靠文档约定。
  const defaults = panelDefaults(new Map(files.map((file) => [file.path, file.text])), result.playbook.panel);
  assert.equal(defaults.get('corpus.enabled'), false);
  assert.equal(defaults.get('corpus.scene'), CORPUS_DEFAULTS.scene);
  assert.equal(defaults.get('corpus.retentionDays'), CORPUS_DEFAULTS.retentionDays);
  assert.equal(defaults.get('corpus.promptBudget'), CORPUS_DEFAULTS.promptBudget);
});

/* ── 默认关闭 ───────────────────────────────────────────────── */

test('模块默认关闭：不挂载、不注入、工具不可用、不落盘', async (t) => {
  const h = await corpusHarness(t, { modules: {} });
  const note = await corpusAskPrivate(h, '在吗');
  assert.ok(note === null || !note.includes('语料：'), `默认关闭不应注入：\n${note ?? ''}`);
  const out = await corpusExec(h, 'corpus_stats', {});
  assert.equal(isFailed(out), true);
  assert.match(textOf(out), /不挂载/);
  assert.equal(existsSync(join(h.stateRoot, CORPUS_PACK_ID)), false, '默认关闭不应写任何状态');
  assert.equal(h.fetchCalls().length, 0);
  assert.equal(h.modelCalls(), 0);
});

test('显式 enabled:false 在运行时生效：工具不可用、导入不落盘', async (t) => {
  const h = await corpusHarness(t, { modules: { 'corpus.enabled': false } });
  await corpusAskPrivate(h, '在吗');
  const out = await corpusExec(h, 'corpus_import_paste', { text: '不该落盘。' });
  assert.equal(isFailed(out), true);
  assert.match(textOf(out), /不挂载/);
  assert.equal(existsSync(statePath(h)), false);
});

/* ── 四种导入源 ─────────────────────────────────────────────── */

test('粘贴导入：原文只写数据目录，安装目录逐字节不变', async (t) => {
  const before = treeOf(PACKAGE_DIR);
  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  const { after } = await corpusAuthorizeAndExec(h, 'corpus_import_paste', {
    text: '今天天气不错。\n\n我们去公园吧！',
    title: '样例',
  });
  assert.match(after, /导入了来源 s1「样例」/);
  assert.match(after, /不写进安装目录/);
  assert.equal(stored(h).sources.length, 1);
  assert.equal(stored(h).paragraphs.length, 2);
  assert.match(readFileSync(statePath(h), 'utf8'), /今天天气不错/);
  assert.deepEqual(treeOf(PACKAGE_DIR), before, '导入不应改动安装目录');
  assert.equal(h.fetchCalls().length, 0);
});

test('粘贴导入也受单次上限约束：超限拒绝、不落盘', async (t) => {
  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  const { after } = await corpusAuthorizeAndExec(h, 'corpus_import_paste', {
    text: 'x'.repeat(MAX_IMPORT_BYTES + 1),
  });
  assert.match(after, /超过上限/);
  assert.equal(existsSync(statePath(h)), false);
});

test('本地导入：绝对路径可用；相对路径、目录、缺失、二进制与超大文件被拒', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'sample.txt');
  writeFileSync(file, '本地文件里的句子。\n\n第二段。');
  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  const { after } = await corpusAuthorizeAndExec(h, 'corpus_import_local', { path: file });
  assert.match(after, /导入了来源 s1「sample\.txt」/);
  assert.match(readFileSync(statePath(h), 'utf8'), /本地文件里的句子/);

  // 路径守卫的负例直接打纯函数：每个都还要一次 C 级确认才能经壳走到，不值得，也不测别的层。
  await assert.rejects(readLocalText('relative.txt'), /绝对路径/);
  await assert.rejects(readLocalText(dir), /普通文件/);
  await assert.rejects(readLocalText(join(dir, 'nope.txt')), /读不到文件/);
  const binary = join(dir, 'binary.bin');
  writeFileSync(binary, Buffer.from([0, 1, 2, 3, 0, 255]));
  await assert.rejects(readLocalText(binary), /二进制/);
  const huge = join(dir, 'huge.txt');
  writeFileSync(huge, 'x'.repeat(MAX_IMPORT_BYTES + 1));
  await assert.rejects(readLocalText(huge), /超过单次导入上限/);
});

test('网址导入：未授权 0 请求；授权后只请求 1 次、手动重定向、原文入库', async (t) => {
  const fake = makeCorpusFetch(async () => okResponse('线上语料一。\n\n线上语料二。'));
  const h = await corpusHarness(t, { respond: fake.port });
  await corpusAskPrivate(h, '在吗');

  const url = 'https://93.184.216.34/corpus.txt?token=not-stored';
  const denied = await corpusExec(h, 'corpus_import_url', { url });
  assert.equal(isFailed(denied), true);
  assert.match(textOf(denied), /未授权/);
  assert.equal(fake.calls.length, 0, '未授权不联网');

  const { after } = await corpusAuthorizeAndExec(h, 'corpus_import_url', { url });
  assert.match(after, /导入了来源 s1/);
  assert.equal(fake.calls.length, 1, '授权后只请求一次');
  assert.equal(fake.calls[0]!.url, url);
  assert.equal(fake.calls[0]!.redirect, 'manual', '重定向由实现逐跳复核，不交给 fetch 跟随');
  const source = stored(h).sources[0]!;
  assert.equal(source.origin, 'https://93.184.216.34/corpus.txt', '来源脱敏：查询串不进状态');
  assert.equal(h.modelCalls(), 0);
});

test('网址超时：超时即失败，只试一次', async () => {
  let calls = 0;
  const port: FetchPort = async (_url, init) => {
    calls += 1;
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
  };
  await assert.rejects(fetchCorpusUrl('https://93.184.216.34/x', { port, timeoutMs: 20 }), /超时/);
  assert.equal(calls, 1, '超时也只请求一次');
});

test('调用前已中止的 signal：一个请求都不发', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const port: FetchPort = async () => {
    calls += 1;
    return okResponse('不该被请求');
  };
  await assert.rejects(
    fetchCorpusUrl('https://93.184.216.34/x', { port, signal: controller.signal }),
    /已中止/,
  );
  assert.equal(calls, 0);
});

test('text() 与 abort 赛跑：端口不遵守 abort 也不会挂住', async () => {
  let calls = 0;
  const port: FetchPort = async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: () => new Promise<string>(() => {}),
    };
  };
  await assert.rejects(fetchCorpusUrl('https://93.184.216.34/x', { port, timeoutMs: 20 }), /超时|中止/);
  assert.equal(calls, 1);
});

test('FFA 导入：JSON 信封与本地路径两种入口；SHA-256 不符拒绝', async (t) => {
  const dir = tempDir(t);
  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  const content = 'FFA 里的语料。\n\n第二段。';
  const sha = createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');
  const good = JSON.stringify({ item: 'demo', version: '1.0.0', title: '演示包', content, sha256: sha });
  const { after } = await corpusAuthorizeAndExec(h, 'corpus_import_ffa', { json: good });
  assert.match(after, /导入了来源 s1「演示包」/);
  assert.equal(stored(h).sources[0]!.origin, 'FFA demo@1.0.0');

  // path 分支：同一信封从本地文件读入。
  const file = join(dir, 'bundle.json');
  writeFileSync(file, good);
  const viaPath = await corpusAuthorizeAndExec(h, 'corpus_import_ffa', { path: file });
  assert.match(viaPath.after, /导入了来源 s2/);
  assert.equal(stored(h).sources[1]!.origin, 'FFA demo@1.0.0');

  const bad = JSON.stringify({ content: '另一段。', sha256: 'deadbeef' });
  const rejected = await corpusAuthorizeAndExec(h, 'corpus_import_ffa', { json: bad });
  assert.match(rejected.after, /SHA-256/);
  assert.equal(stored(h).sources.length, 2, '校验不符不落盘');

  // path/json 二选一是参数错误，不是静默选一个（C 级每次调用都要确认，所以走完整流程）。
  const both = await corpusAuthorizeAndExec(h, 'corpus_import_ffa', { path: file, json: good });
  assert.match(both.after, /只给一个/);
  assert.equal(stored(h).sources.length, 2, '参数错误不落盘');
});

test('FFA 服务导入：用已保存的安装凭据请求服务基址，Bearer 不进回执', async (t) => {
  const token = 'tok_abcdefgh';
  const credential = JSON.stringify({
    issuer: 'https://ffahub.net',
    audience: 'humanlike-remake',
    subject: 'ffa_bot_1',
    accessToken: token,
    expiresAt: Date.now() + 60_000,
    installationId: 'install-1',
  });
  const fake = makeCorpusFetch(async () =>
    okResponse(JSON.stringify({ item: 'remote', content: '来自服务的内容。' })),
  );
  const h = await corpusHarness(t, {
    respond: fake.port,
    secret: () => credential,
    ffaPairing: {
      enabled: true,
      hubBaseUrl: 'https://hub.test',
      serviceId: 'humanlike-remake',
      label: '',
      // 公网 IP 字面量：不查 DNS，测试不出网。
      serviceBaseUrl: 'https://93.184.216.34/api',
    },
  });
  await corpusAskPrivate(h, '在吗');
  const { after } = await corpusAuthorizeAndExec(h, 'corpus_import_ffa', {
    service: '/v1/content/1',
  });
  assert.match(after, /导入了来源 s1/);
  assert.equal(stored(h).sources[0]!.origin, 'FFA remote');
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]!.url, 'https://93.184.216.34/api/v1/content/1');
  assert.equal(fake.calls[0]!.headers?.authorization, `Bearer ${token}`);
  assert.ok(!after.includes(token), '回执不能出现令牌');
});

test('FFA 信封的 title/origin 有长度上限：不放大进每个段落标题', async (t) => {
  const long = 'x'.repeat(500);
  const parsed = parseFfaBundle(JSON.stringify({ item: long, version: long, title: long, content: '正文。' }));
  assert.ok((parsed.title ?? '').length <= SOURCE_LABEL_MAX);
  assert.ok(parsed.origin.length <= SOURCE_ORIGIN_MAX);

  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  await corpusAuthorizeAndExec(h, 'corpus_import_ffa', {
    json: JSON.stringify({ title: long, content: '第一段。\n\n第二段。' }),
  });
  for (const paragraph of stored(h).paragraphs) {
    assert.ok(paragraph.title.length <= PARAGRAPH_TITLE_MAX, paragraph.title);
  }
});

/* ── 网址守卫 ───────────────────────────────────────────────── */

test('网址守卫：localhost、内网字面量、非 http(s) 都拒绝，0 请求', async (t) => {
  const fake = makeCorpusFetch(async () => okResponse('不该被请求'));
  const h = await corpusHarness(t, { respond: fake.port });
  await corpusAskPrivate(h, '在吗');
  const first = await corpusAuthorizeAndExec(h, 'corpus_import_url', {
    url: 'http://localhost:8080/corpus.txt',
  });
  assert.match(first.after, /拒绝内网/);
  assert.equal(fake.calls.length, 0);
  for (const url of [
    'http://10.0.0.1/corpus.txt',
    'https://127.0.0.1/corpus.txt',
    'https://172.20.1.1/corpus.txt',
    'https://192.168.1.1/corpus.txt',
    'https://[::1]/corpus.txt',
    // IPv4 映射/兼容形态：URL 规范化写成十六进制，字符串前缀判定会漏。
    'https://[::ffff:127.0.0.1]/corpus.txt',
    'https://[::ffff:192.168.1.1]/corpus.txt',
    'https://[::192.168.1.1]/corpus.txt',
    'https://[fec0::1]/corpus.txt',
    'https://[64:ff9b::7f00:1]/corpus.txt',
    'https://[2002:c0a8:101::]/corpus.txt',
    'ftp://93.184.216.34/corpus.txt',
    'file:///etc/passwd',
  ]) {
    const out = await corpusExec(h, 'corpus_import_url', { url });
    assert.equal(isFailed(out), true, url);
    assert.match(textOf(out), /网址导入失败/, url);
  }
  assert.equal(fake.calls.length, 0, '被拒的地址一个请求都不发');
});

test('地址判定按字节：字面量、IPv6 过渡形态与域名解析到内网都算私有', async () => {
  const hostOf = (url: string): string => new URL(url).hostname.replace(/^\[|\]$/g, '');
  for (const url of [
    'http://127.0.0.1/',
    'http://10.1.2.3/',
    'http://169.254.1.1/',
    'http://[::1]/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://[fec0::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:10.0.0.1]/',
    'http://[::192.168.1.1]/',
    'http://[64:ff9b::7f00:1]/',
    'http://[2002:7f00:1::]/',
  ]) {
    assert.equal(isPrivateAddress(hostOf(url)), true, url);
  }
  assert.equal(isPrivateAddress('localhost'), true);
  assert.equal(isPrivateAddress('93.184.216.34'), false);
  assert.equal(isPrivateAddress('2606:4700:4700::1111'), false);
  assert.equal(isPrivateAddress(hostOf('http://[2606:4700:4700::1111]/')), false);

  await assert.rejects(assertSafeTarget('https://internal.example/corpus.txt', async () => ['10.0.0.5']), /内网/);
  await assert.rejects(assertSafeTarget('https://internal.example/corpus.txt', async () => ['93.184.216.34', '127.0.0.1']), /内网/);
  await assert.rejects(assertSafeTarget('https://internal.example/corpus.txt', async () => {
    throw new Error('dns down');
  }), /无法解析/);
  const ok = await assertSafeTarget('https://internal.example/corpus.txt', async () => ['93.184.216.34']);
  assert.equal(ok.hostname, 'internal.example');
});

test('重定向逐跳复核：302 指向内网时第二跳不发', async (t) => {
  const fake = makeCorpusFetch(async () => redirect(302, 'http://10.0.0.5/secret.txt'));
  const h = await corpusHarness(t, { respond: fake.port });
  await corpusAskPrivate(h, '在吗');
  const { after } = await corpusAuthorizeAndExec(h, 'corpus_import_url', {
    url: 'https://93.184.216.34/start.txt',
  });
  assert.match(after, /拒绝内网/);
  assert.equal(fake.calls.length, 1, '第一跳发了；第二跳在守卫处被拦，不再请求');
});

test('重定向到公网可以继续：每一跳都重新过守卫', async (t) => {
  const fake = makeCorpusFetch(async (url) =>
    url.endsWith('/start.txt') ? redirect(301, '/next.txt') : okResponse('第二跳的语料。'),
  );
  const h = await corpusHarness(t, { respond: fake.port });
  await corpusAskPrivate(h, '在吗');
  const { after } = await corpusAuthorizeAndExec(h, 'corpus_import_url', {
    url: 'https://93.184.216.34/start.txt',
  });
  assert.match(after, /导入了来源 s1/);
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.calls[1]!.url, 'https://93.184.216.34/next.txt');
});

test('解析后再核一次：响应回来时 DNS 变成内网就丢弃响应', async () => {
  let resolutions = 0;
  const resolve = async (): Promise<readonly string[]> => {
    resolutions += 1;
    return resolutions === 1 ? ['93.184.216.34'] : ['127.0.0.1'];
  };
  const port: FetchPort = async () => okResponse('不该被采用');
  await assert.rejects(fetchCorpusUrl('https://rebind.example/x', { port, resolve }), /内网/);
  assert.equal(resolutions, 2, '请求前一次、响应后一次');
});

test('重定向次数用尽：明确失败，不无限跟', async (t) => {
  const fake = makeCorpusFetch(async () => redirect(302, '/loop'));
  const h = await corpusHarness(t, { respond: fake.port });
  await corpusAskPrivate(h, '在吗');
  const { after } = await corpusAuthorizeAndExec(h, 'corpus_import_url', {
    url: 'https://93.184.216.34/start.txt',
  });
  assert.match(after, /跳转超过/);
  assert.equal(fake.calls.length, 4, 'MAX_REDIRECTS=3 → 第一跳 + 3 次跟随');
});

test('非 2xx：只试一次，不重试', async (t) => {
  const fake = makeCorpusFetch(async () => failure(500));
  const h = await corpusHarness(t, { respond: fake.port });
  await corpusAskPrivate(h, '在吗');
  const { after } = await corpusAuthorizeAndExec(h, 'corpus_import_url', {
    url: 'https://93.184.216.34/x.txt',
  });
  assert.match(after, /HTTP 500/);
  assert.match(after, /没有重试/);
  assert.equal(fake.calls.length, 1);
});

test('响应字节上限：实际字节与声明的 content-length 都核，超限不落盘', async (t) => {
  const fake = makeCorpusFetch(async () => okResponse('x'.repeat(FETCH_MAX_BYTES + 1)));
  const h = await corpusHarness(t, { respond: fake.port });
  await corpusAskPrivate(h, '在吗');
  const actual = await corpusAuthorizeAndExec(h, 'corpus_import_url', {
    url: 'https://93.184.216.34/big.txt',
  });
  assert.match(actual.after, /超过上限/);
  assert.equal(fake.calls.length, 1);
  assert.equal(existsSync(statePath(h)), false, '超限响应不落盘');

  const declaredFake = makeCorpusFetch(async () =>
    okResponse('short', { 'content-length': String(FETCH_MAX_BYTES + 1) }),
  );
  const h2 = await corpusHarness(t, { respond: declaredFake.port });
  await corpusAskPrivate(h2, '在吗');
  const declared = await corpusAuthorizeAndExec(h2, 'corpus_import_url', {
    url: 'https://93.184.216.34/declared.txt',
  });
  assert.match(declared.after, /声明/);
  assert.match(declared.after, /超过上限/);
  assert.equal(declaredFake.calls.length, 1);
});

test('私人原话不外发：原样、URL 编码与双层编码都拒绝，0 请求', async (t) => {
  const fake = makeCorpusFetch(async () => okResponse('无害语料。'));
  const h = await corpusHarness(t, { respond: fake.port });
  const privateText = '我今天真的特别特别难过，因为面试没过';
  await corpusAskPrivate(h, privateText);
  // 再聊一轮：私人原话落进历史窗口，核对时才能比对（当轮来信本身不在历史里）。
  await corpusAskPrivate(h, '在吗');
  // 先把网址导入授权一次（无害地址），之后带原话的地址直接走实现。
  await corpusAuthorizeAndExec(h, 'corpus_import_url', { url: 'https://93.184.216.34/ok.txt' });
  const callsAfterOk = fake.calls.length;
  const once = encodeURIComponent(privateText);
  const twice = encodeURIComponent(once);
  for (const query of [privateText, once, twice]) {
    const out = await corpusExec(h, 'corpus_import_url', {
      url: `https://93.184.216.34/x?q=${query}`,
    });
    assert.match(textOf(out), /不把它发出去/, query);
  }
  assert.equal(fake.calls.length, callsAfterOk, '私人原话不触发请求');
});

/* ── 召回、统计、梗词 ───────────────────────────────────────── */

test('BM25 召回：命中给片段，未命中不假装记得，空库另说', async (t) => {
  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  const empty = textOf(await corpusExec(h, 'corpus_recall', { query: '空库查询' }));
  assert.match(empty, /语料库还是空的/);
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', {
    text: '我喜欢在雨天喝茶。\n\n咖啡因会让我睡不着。',
  });
  const hit = textOf(await corpusExec(h, 'corpus_recall', { query: '雨天喝茶' }));
  assert.match(hit, /本地语料召回/);
  assert.match(hit, /雨天喝茶/);
  const miss = textOf(await corpusExec(h, 'corpus_recall', { query: '火箭发动机' }));
  assert.match(miss, /没有命中/);
  assert.match(miss, /不假装记得/);
});

test('统计只返回派生值：不回任何原文', async (t) => {
  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', {
    text: '今天下了小雨。\n\n窗外的树很绿。',
  });
  const stats = textOf(await corpusExec(h, 'corpus_stats', {}));
  assert.match(stats, /派生统计/);
  assert.match(stats, /平均句长/);
  assert.match(stats, /句尾语气词/);
  assert.doesNotMatch(stats, /今天下了小雨/);
  assert.doesNotMatch(stats, /窗外的树很绿/);

  // 纯函数层：统计里只有数字与闭集标签，没有原文片段。
  const derived = styleStatsOf(['短句！', '这一句稍微长一点点，带一个逗号。']);
  assert.equal(derived.docs, 2);
  assert.ok(derived.sentences >= 2);
  assert.ok(derived.shortRatio > 0);
});

test('梗词候选：重复出现的词进入候选；无匹配与空库分开报告', async (t) => {
  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  const empty = textOf(await corpusExec(h, 'corpus_terms', { query: '绿皮科技' }));
  assert.match(empty, /语料库还是空的/);
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', {
    text: [
      '绿皮科技真好用。',
      '今天绿皮科技又来了。',
      '我觉得绿皮科技很强。',
      '绿皮科技的文档也清楚。',
      '他们说绿皮科技很快。',
    ].join('\n\n'),
  });
  const terms = textOf(await corpusExec(h, 'corpus_terms', {}));
  assert.match(terms, /梗词候选/);
  assert.match(terms, /绿皮科技/);
  const noMatch = textOf(await corpusExec(h, 'corpus_terms', { query: '完全不存在的词' }));
  assert.match(noMatch, /没有段落匹配/);
  assert.doesNotMatch(noMatch, /还是空的/);
  // 纯函数层：不够频次的词不冒充候选。
  assert.deepEqual(mineTerms(['一次而已']), []);
});

/* ── 删除、导出、保留期 ────────────────────────────────────── */

test('按来源删除后不可检索：召回、导出都不再含它，墓碑只留标识', async (t) => {
  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', { text: '桂花暗号只在这里出现。' });
  await corpusExec(h, 'corpus_import_paste', { text: '另一个主题完全不同。' });
  const before = textOf(await corpusExec(h, 'corpus_recall', { query: '桂花暗号' }));
  assert.match(before, /桂花暗号/);

  const { after } = await corpusAuthorizeAndExec(h, 'corpus_forget', { source: 's1' });
  assert.match(after, /已删除来源 \[s1\]/);
  assert.match(after, /不可再检索/);

  // 换一个查询：同参数同会话会命中回执去重，拿到删除前的旧回执。
  const miss = textOf(await corpusExec(h, 'corpus_recall', { query: '桂花' }));
  assert.match(miss, /没有命中/);

  const exported = textOf(await corpusExec(h, 'corpus_export', {}));
  assert.doesNotMatch(exported, /桂花暗号/);
  assert.match(exported, /另一个主题完全不同/);
  const state = readFileSync(statePath(h), 'utf8');
  assert.match(state, /"kind": "source"/, '墓碑是判别联合');
  assert.match(state, /"sourceId": "s1"/, '墓碑保留来源标识');
  assert.doesNotMatch(state, /桂花暗号/, '正文已删除');
});

test('导入者作用域：导出/删除/召回都只作用于自己导入的部分（默认隔离）', async (t) => {
  const h = await corpusHarness(t, { scopes: [CORPUS_SESSION_A, 'sess-b'] });
  await corpusAskPrivate(h, '在吗');
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', { text: 'A 导入的资料。' });
  await corpusAsk(h, 'B 来了', { senderKey: 'private:u-b', sessionKey: 'sess-b', sender: 'u-b' });

  const bExport = await corpusExec(h, 'corpus_export', {}, { session: 'sess-b' });
  assert.equal(isFailed(bExport), true);
  assert.match(textOf(bExport), /没有可导出的/);
  const bForget = await corpusAuthorizeAndExec(h, 'corpus_forget', { source: 's1' }, { session: 'sess-b' });
  assert.match(bForget.after, /不是你导入的/);
  // 默认按导入者隔离：B 召回不到 A 的私聊语料。
  const bRecall = textOf(await corpusExec(h, 'corpus_recall', { query: '资料' }, { session: 'sess-b' }));
  assert.doesNotMatch(bRecall, /A 导入的资料/);

  // A 自己的导出与删除仍然可用。
  const aExport = textOf(await corpusExec(h, 'corpus_export', {}, { session: 'sess-a' }));
  assert.match(aExport, /A 导入的资料/);
  const aForget = await corpusAuthorizeAndExec(h, 'corpus_forget', { all: true }, { session: 'sess-a' });
  assert.match(aForget.after, /已清空自己导入的语料/);
  assert.equal(stored(h).sources.length, 0);
});

test('回执范围：旧档缺范围标签时换号重新导出语料，审计只新增一条当前范围的记录', async (t) => {
  const h = await corpusHarness(t, { start: false });
  // 旧档：没有范围标签的导出成功回执（version 1 缺 status 视为成功），去重键同一公式。
  const dedupeKey = createHash('sha256')
    .update(stableJson([CORPUS_PACK_ID, CORPUS_PACK_VERSION, CORPUS_MODULE_ID, 'corpus_export', CORPUS_SESSION_A, {}]))
    .digest('hex');
  writeFileSync(join(h.dataDir, 'humanlike-remake', 'receipts.json'), JSON.stringify({
    version: 1,
    receipts: [{
      sessionId: CORPUS_SESSION_A, operationId: 'op-export-0', dedupeKey, createdAt: '2026-01-01T00:00:00.000Z',
      packId: CORPUS_PACK_ID, packVersion: CORPUS_PACK_VERSION, moduleId: CORPUS_MODULE_ID, toolId: 'corpus_export',
      text: '旧档导出的正文',
    }],
  }));
  await h.world.start(h.host);
  await corpusAskPrivate(h, '在吗');
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', { text: '放行重跑也要留审计的语料。' });
  const auditPath = join(h.dataDir, 'humanlike-remake', 'export-audit.json');
  const entriesOf = (): Array<{ scope?: { session?: string; subject?: string }; records?: number }> =>
    existsSync(auditPath)
      ? (JSON.parse(readFileSync(auditPath, 'utf8')) as { entries: Array<{ scope?: { session?: string; subject?: string }; records?: number }> }).entries
      : [];

  // 旧档回执范围对不上：只读导出换新操作号放行重新执行，审计恰好多一条且
  // 属于当前范围——放行重跑绕不过审计，回放与拒绝也都不记审计。
  const fresh = await corpusExec(h, 'corpus_export', {}, { operationId: 'op-export-1' });
  assert.equal(isFailed(fresh), false, textOf(fresh));
  assert.doesNotMatch(textOf(fresh), /旧档导出的正文/, '放行后返回的是这次算出的导出结果');
  assert.equal(entriesOf().length, 1, '放行重跑后审计恰好一条：重跑不会被去重绕过');
  const entry = entriesOf()[entriesOf().length - 1];
  assert.equal(entry?.scope?.session, CORPUS_SESSION_A, '审计条目属于当前范围');
  assert.equal(entry?.scope?.subject, 'u-a');

  // 旧档操作号跨范围：照旧拒绝，也不再多记审计。
  const original = await corpusExec(h, 'corpus_export', {}, { operationId: 'op-export-0' });
  assert.equal(isFailed(original), true, textOf(original));
  assert.match(textOf(original), /作用域/);
  assert.equal(entriesOf().length, 1, '被拒的投递不执行也不记审计');
});

test('同包共享开关：只放宽不带主体的群级语料，不放宽导出与删除', () => {
  const owner = { conversation: 'group:g1', person: 'u-a' };
  const source = {
    id: 's1',
    kind: 'paste' as const,
    label: '群里 A 导入的资料',
    origin: '粘贴',
    format: 'text',
    importedAt: 1,
    bytes: 1,
    chars: 1,
    paragraphs: 1,
    owner,
  };
  const paragraph = { id: 'd1', sourceId: 's1', title: 't', text: '群里 A 导入的资料。', at: 1, chars: 1 };
  const data = { version: 2 as const, nextSource: 2, nextParagraph: 2, sources: [source], paragraphs: [paragraph], tombstones: [] };
  const scope: ModuleScope = {
    pack: CORPUS_PACK_ID,
    request: {
      pack: CORPUS_PACK_ID,
      location: { kind: 'group', id: 'g1' },
      session: 'sess-g',
      subject: 'u-b',
    },
    speakers: new Set(['u-b']),
    work: false,
    scene: 'default',
    plane: 'conversation',
    now: Date.now(),
    notes: [],
  };
  // 默认关：B 看不到 A 在群里导入的语料。
  assert.equal(corpusInScope(data, scope, false).sources.length, 0);
  // 打开共享：不带主体的群级语料对同群可见。
  assert.equal(corpusInScope(data, scope, true).sources.length, 1);
  // 私聊位置永远按人：共享开关也不放宽。
  const privateData = {
    ...data,
    sources: [{ ...source, owner: { conversation: 'private:u-a', person: 'u-a' } }],
  };
  assert.equal(corpusInScope(privateData, scope, true).sources.length, 0);
});

test('保留期：读路径先过滤，下次写入时清理', async (t) => {
  const h = await corpusHarness(t, { panel: { 'corpus.retentionDays': 7 } });
  await corpusAskPrivate(h, '在吗');
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', { text: '会过期的语料句子。' });
  // 把来源与段落都改老：与面板维护测试同一做法，不依赖真实时间流逝。
  const data = stored(h);
  const old = Date.now() - 8 * DAY_MS;
  const aged = {
    ...data,
    sources: data.sources.map((source) => ({ ...source, importedAt: old })),
    paragraphs: data.paragraphs.map((paragraph) => ({ ...paragraph, at: old })),
  };
  writeFileSync(statePath(h), JSON.stringify(aged));

  const miss = textOf(await corpusExec(h, 'corpus_recall', { query: '过期语料' }));
  assert.match(miss, /语料库还是空的|没有命中/, '读路径不返回超期内容');
  assert.doesNotMatch(miss, /会过期的语料句子/);

  await corpusExec(h, 'corpus_import_paste', { text: '新导入的语料。' });
  const after = stored(h);
  assert.equal(after.sources.length, 1, '旧来源在写入时被清理');
  assert.equal(after.paragraphs.length, 1);
  assert.match(after.paragraphs[0]!.text, /新导入的语料/);
});

test('先清理再核容量：过期语料不挡住新导入', async (t) => {
  const h = await corpusHarness(t, { panel: { 'corpus.retentionDays': 7 } });
  await corpusAskPrivate(h, '在吗');
  const old = Date.now() - 30 * DAY_MS;
  const huge = '旧'.repeat(1_999_999);
  // 手造一份快满库的旧档案：不清理由它的话，任何新导入都会超过总量上限。
  writeArchive(h, {
    version: 2,
    nextSource: 2,
    nextParagraph: 2,
    sources: [
      {
        id: 's1',
        kind: 'paste',
        label: '旧语料',
        origin: '粘贴',
        format: 'text',
        importedAt: old,
        bytes: huge.length,
        chars: huge.length,
        paragraphs: 1,
      },
    ],
    paragraphs: [{ id: 'd1', sourceId: 's1', title: '旧语料 #1', text: huge, at: old, chars: huge.length }],
    tombstones: [],
  });
  const { after } = await corpusAuthorizeAndExec(h, 'corpus_import_paste', { text: '新的小语料。' });
  assert.match(after, /导入了来源 s2/);
  assert.match(after, /顺带清理了超期数据/);
  const data = stored(h);
  assert.equal(data.sources.length, 1);
  assert.equal(data.sources[0]!.id, 's2');
});

test('版本不符：保留原档并拒绝写入，不拿空档覆盖', async (t) => {
  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  const original = JSON.stringify({ version: 99, sources: [], docs: [] });
  writeArchive(h, JSON.parse(original));
  const { after } = await corpusAuthorizeAndExec(h, 'corpus_import_paste', { text: '新语料。' });
  assert.match(after, /旧档不可用/);
  assert.match(after, /拒绝写入/);
  assert.equal(readFileSync(statePath(h), 'utf8'), original, '旧档逐字节保留');
});

test('卸载不删档：停掉世界后状态文件仍在', async (t) => {
  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', { text: '卸载后还要在的语料。' });
  assert.equal(existsSync(statePath(h)), true);
  await h.world.stop();
  assert.equal(existsSync(statePath(h)), true, '卸载/停止不删档');
});

/* ── 场景预设：每个 -scene 差异各一条 ───────────────────────── */

async function seeded(t: TestContext, panel?: Record<string, unknown>): Promise<CorpusHarness> {
  const h = await corpusHarness(t, {
    scopes: [CORPUS_SESSION_A, CORPUS_GROUP_SESSION],
    ...(panel === undefined ? {} : { panel }),
  });
  await corpusAskPrivate(h, '在吗');
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', { text: '雨天喝茶让人安静。' });
  // 群里的召回要群里自己导入的来源：私聊导入的按人隔离，不进群。
  await corpusAskGroup(h, '群里在吗');
  await corpusAuthorizeAndExec(
    h,
    'corpus_import_paste',
    { text: '雨天喝茶在群里也安静。' },
    { session: CORPUS_GROUP_SESSION },
  );
  return h;
}

const MARKER = '## 语料参考';

test('scene default：私聊与群聊都注入', async (t) => {
  const h = await seeded(t);
  assert.match((await corpusAskPrivate(h, '想喝点雨天喝茶')) ?? '', new RegExp(MARKER));
  assert.match((await corpusAskGroup(h, '群里的雨天喝茶')) ?? '', new RegExp(MARKER));
});

test('scene group：只在群聊注入；私聊里静态说明也收掉', async (t) => {
  const h = await seeded(t, { 'corpus.scene': 'group' });
  const priv = await corpusAskPrivate(h, '想喝点雨天喝茶');
  assert.ok(priv === null || !priv.includes(MARKER), `group 预设不应注入私聊：\n${priv ?? ''}`);
  assert.ok(priv === null || !priv.includes('语料：'), '静态说明也应收掉');
  assert.match((await corpusAskGroup(h, '群里的雨天喝茶')) ?? '', new RegExp(MARKER));
});

test('scene private：只在私聊注入；群聊里静态说明也收掉', async (t) => {
  const h = await seeded(t, { 'corpus.scene': 'private' });
  const group = await corpusAskGroup(h, '群里的雨天喝茶');
  assert.ok(group === null || !group.includes(MARKER), `private 预设不应注入群聊：\n${group ?? ''}`);
  assert.ok(group === null || !group.includes('语料：'), '静态说明也应收掉');
  assert.match((await corpusAskPrivate(h, '想喝点雨天喝茶')) ?? '', new RegExp(MARKER));
});

test('scene quiet：完全不注入，工具仍可用', async (t) => {
  const h = await seeded(t, { 'corpus.scene': 'quiet' });
  const priv = await corpusAskPrivate(h, '想喝点雨天喝茶');
  assert.ok(priv === null || !priv.includes(MARKER), `quiet 预设不应注入：\n${priv ?? ''}`);
  assert.ok(priv === null || !priv.includes('语料：'));
  const stats = textOf(await corpusExec(h, 'corpus_stats', {}));
  assert.match(stats, /派生统计/);
  assert.equal(h.fetchCalls().length, 0);
});

/* ── 面板 RPC ──────────────────────────────────────────────── */

test('语料面板：快照、场景/保留期/预算写入、维护清理', async (t) => {
  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', { text: '面板语料。' });

  const snapshot = (await corpusInvokePanel(h, 'snapshot')) as Record<string, unknown>;
  assert.equal((snapshot['counts'] as Record<string, number>)['sources'], 1);
  assert.equal(snapshot['scene'], CORPUS_DEFAULTS.scene);
  assert.equal(snapshot['retentionDays'], CORPUS_DEFAULTS.retentionDays);
  assert.equal(snapshot['budgetChars'], CORPUS_DEFAULTS.promptBudget);
  assert.deepEqual((snapshot['sources'] as Array<Record<string, unknown>>)[0]!['id'], 's1');

  await corpusInvokePanel(h, 'setScene', ['group']);
  await corpusInvokePanel(h, 'setRetention', [30]);
  await corpusInvokePanel(h, 'setBudget', [120]);
  const updated = (await corpusInvokePanel(h, 'snapshot')) as Record<string, unknown>;
  assert.equal(updated['scene'], 'group');
  assert.equal(updated['retentionDays'], 30);
  assert.equal(updated['budgetChars'], 120);

  // 维护：把档案改老，面板维护按保留期清理并落盘。
  const data = stored(h);
  const old = Date.now() - 400 * DAY_MS;
  writeFileSync(
    statePath(h),
    JSON.stringify({
      ...data,
      sources: data.sources.map((source) => ({ ...source, importedAt: old })),
      paragraphs: data.paragraphs.map((paragraph) => ({ ...paragraph, at: old })),
    }),
  );
  const maintained = (await corpusInvokePanel(h, 'maintain')) as Record<string, unknown>;
  assert.equal((maintained['removed'] as Record<string, number>)['sources'], 1);
  assert.equal(stored(h).sources.length, 0);

  await assert.rejects(corpusInvokePanel(h, 'setRetention', [1]), /必须在/);
  await assert.rejects(corpusInvokePanel(h, 'noSuchMethod'), /未知/);
});

/* ── 零模型 ────────────────────────────────────────────────── */

test('零模型零网络：全套工具跑通，modelFacts 零访问，非网址路径零请求', async (t) => {
  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', { text: '零模型测试语料。\n\n第二段。' });
  await corpusExec(h, 'corpus_recall', { query: '零模型测试' });
  await corpusExec(h, 'corpus_stats', {});
  await corpusExec(h, 'corpus_terms', {});
  await corpusExec(h, 'corpus_export', {});
  await corpusAuthorizeAndExec(h, 'corpus_forget', { all: true });
  assert.equal(h.modelCalls(), 0, '任何 modelFacts 访问都会抛并计数');
  assert.equal(h.fetchCalls().length, 0, '不联网的路径不发请求');
});

/* ── 切段纯函数 ────────────────────────────────────────────── */

test('切段：按空行与句末断开，不重叠，超长段硬切不切开代理对', () => {
  assert.deepEqual(splitParagraphs('  A  \n\n B  '), ['A', 'B']);
  assert.deepEqual(splitParagraphs(''), []);
  const long = '句子。'.repeat(400);
  const pieces = splitParagraphs(long, 100);
  assert.ok(pieces.length > 1);
  for (const piece of pieces) assert.ok([...piece].length <= 100, `段落超长：${piece.length}`);
  assert.equal(pieces.join(''), long, '不重叠也不丢字');
  const emoji = '😀'.repeat(60);
  for (const piece of splitParagraphs(emoji, 50)) {
    assert.equal(piece.includes('\uFFFD'), false, '不切开代理对');
  }
});


/* ── 归属与清空的作用域闸（审查 H16 / H17） ──────────────────── */

/** 一条最小来源：只给归属，范围由 owner.conversation 派生。 */
function sourceFixture(id: string, conversation: string, person?: string) {
  return {
    id,
    kind: 'paste' as const,
    label: `来源 ${id}`,
    origin: '粘贴',
    format: 'text',
    importedAt: 1,
    bytes: 1,
    chars: 1,
    paragraphs: 1,
    owner: { conversation, ...(person === undefined ? {} : { person }) },
  };
}

function dataOf(sources: ReturnType<typeof sourceFixture>[]): CorpusData {
  return {
    version: 2 as const,
    nextSource: sources.length + 1,
    nextParagraph: sources.length + 1,
    sources,
    paragraphs: sources.map((source, index) => ({
      id: `d${index + 1}`,
      sourceId: source.id,
      title: source.label,
      text: `${source.label} 的正文。`,
      at: 1,
      chars: 10,
    })),
    tombstones: [],
  };
}

function groupScopeOf(person: string): ModuleScope {
  return {
    pack: CORPUS_PACK_ID,
    request: {
      pack: CORPUS_PACK_ID,
      location: { kind: 'group', id: 'g1' },
      session: 'sess-g',
      subject: person,
    },
    speakers: new Set([person]),
    work: false,
    scene: 'default',
    plane: 'conversation',
    now: 2,
    notes: [],
  };
}

test('定不下导入者的群级语料不认归属：同群别人读不到也删不了', () => {
  const source = sourceFixture('s1', 'group:g1');
  const data = dataOf([source]);
  assert.equal(corpusInScope(data, groupScopeOf('u-c'), false).sources.length, 0);
  assert.equal(ownsSource(source, { conversation: 'group:g1', person: 'u-c' }), false);
  assert.equal(ownsSource(source, { conversation: 'group:g1' }), false);
  // 显式共享打开时才按群共享（不带主体的群级语料）。
  assert.equal(corpusInScope(data, groupScopeOf('u-c'), true).sources.length, 1);
  // 两边都能确定发言人时才认归属。
  const owned = sourceFixture('s2', 'group:g1', 'u-a');
  assert.equal(ownsSource(owned, { conversation: 'group:g1', person: 'u-a' }), true);
  assert.equal(ownsSource(owned, { conversation: 'group:g1', person: 'u-c' }), false);
});

test('清空只删作用域允许的来源：不在范围的自有语料原样保留', () => {
  const owner = { conversation: 'group:g1', person: 'u-a' };
  const data = dataOf([sourceFixture('s1', 'group:g1', 'u-a'), sourceFixture('s2', 'group:g2', 'u-a')]);
  const report = deleteAll(data, 2, owner, (source) => source.id === 's1');
  assert.equal(report.sources, 1);
  assert.equal(report.whole, false, '还有别人的/别处的来源时不算整库清空');
  assert.deepEqual(data.sources.map((source) => source.id), ['s2']);
  assert.deepEqual(data.paragraphs.map((paragraph) => paragraph.sourceId), ['s2']);
  // 全部允许时才整库清空并只写一条 all 墓碑。
  const rest = dataOf([sourceFixture('s3', 'group:g1', 'u-a')]);
  const whole = deleteAll(rest, 3, owner, () => true);
  assert.equal(whole.whole, true);
  assert.equal(rest.sources.length, 0);
  assert.deepEqual(rest.tombstones.map((item) => item.kind), ['all']);
  // 一条都不允许时什么都不删。
  const none = dataOf([sourceFixture('s4', 'group:g1', 'u-a')]);
  assert.deepEqual(deleteAll(none, 4, owner, () => false), { sources: 0, paragraphs: 0, whole: false });
  assert.equal(none.sources.length, 1);
});


test('私人原话闸压平空白：换行、URL 编码的换行与重复空格都不绕过（审查 M23）', async (t) => {
  const fake = makeCorpusFetch(async () => okResponse('无害语料。'));
  const h = await corpusHarness(t, { respond: fake.port });
  const privateText = '我的私密内容\n第二行秘密也要保住';
  await corpusAskPrivate(h, privateText);
  await corpusAskPrivate(h, '在吗');
  await corpusAuthorizeAndExec(h, 'corpus_import_url', { url: 'https://93.184.216.34/ok.txt' });
  const callsAfterOk = fake.calls.length;
  const queries = [
    privateText,
    encodeURIComponent(privateText),
    privateText.replace('\n', '   '),
    encodeURIComponent(privateText.replace('\n', '  ')),
  ];
  for (const query of queries) {
    const out = await corpusExec(h, 'corpus_import_url', {
      url: `https://93.184.216.34/x?q=${query}`,
    });
    assert.match(textOf(out), /不把它发出去/, query);
  }
  assert.equal(fake.calls.length, callsAfterOk, '私人原话不触发请求');
});

test('句尾语气词先剥标点：带句号的「好吧。」也算（审查 M28）', () => {
  const derived = styleStatsOf(['好吧。', '真的啊！', '这一句没有语气词。']);
  assert.ok(derived.tails.length > 0, `应统计到句尾语气词：${JSON.stringify(derived.tails)}`);
  const words = derived.tails.map((item) => item.word);
  assert.ok(words.includes('吧'), JSON.stringify(derived.tails));
  assert.ok(words.includes('啊'), JSON.stringify(derived.tails));
});


test('corpus_forget 的针覆盖每一段：不是只删来源标签（审查 M42）', async (t) => {
  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', {
    text: '第一段说的是别的事情。\n\n第二段提到周五晚上一起去吃火锅。',
  });
  const recalled = textOf(await corpusExec(h, 'corpus_recall', { query: '火锅' }));
  assert.match(recalled, /火锅/, `先召回第二段，留下回执：${recalled}`);
  const id = stored(h).sources[0]?.id;
  assert.ok(id, '导入后要有来源 id');
  const forgot = await corpusAuthorizeAndExec(h, 'corpus_forget', { source: id });
  assert.match(forgot.after, /已删除来源/);
  const receipts = join(h.dataDir, 'humanlike-remake', 'receipts.json');
  assert.ok(existsSync(receipts), '回执文件应在');
  const text = readFileSync(receipts, 'utf8');
  assert.equal(text.includes('火锅'), false, '被删段落的正文不该留在回执里');
});

/* ── 低级审查补测（L11 / L13 / L16） ─────────────────────────── */

test('省略号与波浪号按句子计数：一句三个波浪号是 100%，不是 300%（审查 L11）', () => {
  const both = styleStatsOf(['好的～～', '嗯……']);
  assert.equal(both.sentences, 2);
  assert.equal(both.waveRatio, 0.5, '两句里一句带波浪号');
  assert.equal(both.ellipsisRatio, 0.5, '两句里一句带省略号');
  const one = styleStatsOf(['好的～～～']);
  assert.equal(one.waveRatio, 1);
  assert.ok(one.waveRatio <= 1 && one.ellipsisRatio <= 1, '比例不能超过 1');
});

test('拉丁梗词按整词挖：长词不切成 8 字碎片（审查 L16）', () => {
  const mined = mineTerms(['internationalization internationalization']);
  assert.deepEqual(mined.map((item) => item.term), ['internationalization']);
  assert.equal(mined[0]?.count, 2);
});

test('网址超时是整次预算：重定向不给每跳一份新的超时（审查 L13）', async () => {
  let calls = 0;
  const port: FetchPort = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 40));
    return redirect(302, '/next');
  };
  // 判据是错因，不是跳数：整次预算会报超时，每跳一份预算会一直跳到上限、报「跳转超过」。
  // 一跳 40ms、预算 100ms，单跳有 2.5 倍余量；跳数与墙钟在全量并发下都会假红。
  await assert.rejects(
    fetchCorpusUrl('https://93.184.216.34/start.txt', {
      port,
      resolve: async () => ['93.184.216.34'],
      timeoutMs: 100,
    }),
    /请求超时/,
  );
  assert.ok(calls >= 1 && calls <= 4, '跳数不超过重定向上限');
});
