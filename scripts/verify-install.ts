/**
 * 干净环境验证（verify:install）：pnpm pack → 解包到空临时目录 → 核清单 → 子进程 import + 干装载。
 *
 * 不联网、不依赖克隆仓库：
 * - 打包只用本机 pnpm，产物写进临时目录；
 * - 入口按解包后的 tarball 的 file: URL import；
 * - 子进程的 cwd 是包目录（只为解析 tsx），入口在临时目录里，
 *   它的任何裸导入都会从临时目录向上找 node_modules，找不到本仓的依赖；
 * - 干装载用宿主同一份 cortico/extensions/dry-mount.ts（绝对路径传给子进程）。
 *
 * 失败信息写清是哪一步、哪个路径：读的人不需要再猜。
 *
 * 用法：tsx scripts/verify-install.ts <包目录>。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

interface PackedManifest {
  name?: string;
  version?: string;
  main?: string;
  files?: string[];
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  cortico?: { kind?: string; api?: number; describe?: string; webUiClient?: string; webUiStyle?: string };
}

function fail(message: string): never {
  throw new Error(`verify:install 失败：${message}`);
}

const packageArg = process.argv[2];
if (packageArg === undefined) fail('缺少包目录参数。用法：tsx scripts/verify-install.ts <包目录>');
const root = resolve(packageArg);
const work = mkdtempSync(join(tmpdir(), 'humanlike-verify-install-'));

/** 跑 pnpm；优先用当前 pnpm 进程的可执行入口，避免 Windows 上再找一个 .cmd。 */
function runPack(packDir: string): void {
  const args = ['pack', '--pack-destination', packDir];
  const execPath = process.env['npm_execpath'];
  const invocation =
    execPath !== undefined && /\.(?:c?js|mjs)$/.test(execPath)
      ? { command: process.execPath, args: [execPath, ...args], shell: false }
      : execPath !== undefined && /\.exe$/i.test(execPath)
        ? { command: execPath, args, shell: false }
        : {
            command: process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
            args,
            shell: process.platform === 'win32',
          };
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: root,
    encoding: 'utf8',
    shell: invocation.shell,
  });
  if (result.status !== 0) {
    fail(`pnpm pack 退出 ${result.status ?? '未知'}\n${result.stdout ?? ''}${result.stderr ?? ''}`);
  }
}

function tarField(header: Buffer, offset: number, length: number): string {
  const raw = header.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? raw.length : end).toString('utf8');
}

/** 最小 tar 解包：只写普通文件；目录、链接与全局头跳过。够读 pnpm pack 的产物，不引第三方依赖。 */
function extractTarball(tgz: Buffer, target: string): string[] {
  const tar = gunzipSync(tgz);
  const wrote: string[] = [];
  let offset = 0;
  let paxPath: string | undefined;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = tarField(header, 0, 100);
    const prefix = tarField(header, 345, 155);
    const size = Number.parseInt(tarField(header, 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(header[156] ?? 0);
    if (Number.isNaN(size)) throw new Error(`tarball 里 ${name} 的 size 头解析失败`);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      // PAX 扩展头：长路径写在下一项的 path= 里。
      const match = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'));
      if (match?.[1] !== undefined) paxPath = match[1];
      continue;
    }
    if (type !== '0' && type !== '\0') continue;
    const full = paxPath ?? (prefix === '' ? name : `${prefix}/${name}`);
    paxPath = undefined;
    const parts = full.split('/');
    if (full.startsWith('/') || /^[A-Za-z]:/.test(full) || parts.some((part) => part === '..')) {
      throw new Error(`tarball 里有越界路径：${full}`);
    }
    const file = join(target, ...parts);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
    wrote.push(full);
  }
  return wrote;
}

/** 清单里的路径必须是包内相对路径，且解包后真的存在。 */
function packagePath(packageDir: string, rel: unknown, label: string): string {
  if (typeof rel !== 'string' || rel === '') fail(`${label} 缺失或不是字符串`);
  // `./dist/index.js` 与 `dist/index.js` 等价；`..`、空段与盘符一律拒绝。
  const normalized = rel.replace(/^(?:\.\/)+/, '');
  if (
    normalized === '' ||
    normalized.startsWith('/') ||
    normalized.includes('\\') ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split('/').some((part) => part === '' || part === '..')
  ) {
    fail(`${label} 不是安全的包内相对路径：${rel}`);
  }
  const abs = resolve(packageDir, normalized);
  if (!abs.startsWith(packageDir + sep)) fail(`${label} 指到包外：${rel}`);
  if (!existsSync(abs)) fail(`${label} 指向的文件不在 tarball 里：${rel}`);
  return abs;
}

const PROBE = String.raw`
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [entryUrl, dryMountUrl, packageDir] = process.argv.slice(2);
const scratch = mkdtempSync(join(tmpdir(), 'humanlike-dry-mount-'));
try {
  const { dryMountWorld, fakeWorldContext } = await import(dryMountUrl);
  const entry = await import(entryUrl);
  const def = entry.default;
  if (def === null || typeof def !== 'object') throw new Error('入口没有默认导出 WorldDefinition');
  if (typeof def.id !== 'string' || def.id === '') throw new Error('默认导出缺少 id');
  if (typeof def.defaults !== 'function') throw new Error('默认导出缺少 defaults()');
  if (typeof def.create !== 'function') throw new Error('默认导出缺少 create()');
  const opts = { scratchDir: scratch, packageDir, hasWebUiClient: true };
  if (typeof def.preflight === 'function') {
    const ctx = fakeWorldContext(def, opts);
    // 单包安装时 World 自己该过 preflight；给一个最小的部署配置，别让旧世界的启用位判成未知。
    mkdirSync(ctx.botDir, { recursive: true });
    writeFileSync(join(ctx.botDir, 'config.json'), JSON.stringify({ worlds: {} }), 'utf8');
    def.preflight(ctx);
    console.log('preflight：单包安装通过');
  }
  const report = await dryMountWorld(def, opts);
  if (report.failures.length > 0) {
    console.error('干装载 failures：');
    for (const line of report.failures) console.error('  - ' + line);
    process.exitCode = 1;
  } else if (report.warnings.length > 0) {
    // 警告也按不合格处理：漏掉 envPrompt 文件只报警告，运行期提示词却是空的。
    console.error('干装载 warnings（按不合格处理）：');
    for (const line of report.warnings) console.error('  ⚠ ' + line);
    process.exitCode = 1;
  } else {
    console.log('干装载通过：' + def.id + '（ok ' + report.ok.length + ' 条，warning 0 条）');
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
`;

try {
  const packDir = join(work, 'pack');
  mkdirSync(packDir);
  runPack(packDir);

  const tarballs = readdirSync(packDir).filter((name) => name.endsWith('.tgz'));
  if (tarballs.length !== 1) {
    fail(`pnpm pack 应产出 1 个 .tgz，实际 ${tarballs.length} 个：${tarballs.join(', ') || '（没有）'}`);
  }
  const tarball = join(packDir, tarballs[0]);

  const unpacked = join(work, 'unpacked');
  mkdirSync(unpacked);
  const entries = extractTarball(readFileSync(tarball), unpacked);
  const packageDir = join(unpacked, 'package');
  if (!existsSync(join(packageDir, 'package.json'))) {
    fail(`tarball 里没有 package/package.json（条目：${entries.slice(0, 5).join(', ')}…）`);
  }
  const strays = entries.filter((name) => name.split('/').includes('node_modules'));
  if (strays.length > 0) fail(`tarball 里混进了 node_modules：${strays.slice(0, 5).join(', ')}`);

  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as PackedManifest;
  for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const) {
    const value = manifest[section];
    if (value !== undefined && Object.keys(value).length > 0) {
      fail(`${section} 不是空表：${JSON.stringify(value)}；干净环境不得再拉任何依赖。`);
    }
  }
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const) {
    for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
      if (/^(?:workspace|file|link):/.test(spec)) {
        fail(`${section}.${name} 还是 ${spec}；出包前必须换成普通版本或删掉。`);
      }
    }
  }

  if (manifest.cortico?.kind !== 'world') fail(`cortico.kind 不是 world：${String(manifest.cortico?.kind)}`);
  const entry = packagePath(packageDir, manifest.main, 'main（入口）');
  packagePath(packageDir, manifest.cortico?.describe, 'cortico.describe');
  packagePath(packageDir, manifest.cortico?.webUiClient, 'cortico.webUiClient');
  packagePath(packageDir, manifest.cortico?.webUiStyle, 'cortico.webUiStyle');
  if (!manifest.files?.includes('dist')) fail('files 没有带上 dist：入口在 dist/index.js，漏了它 tarball 就装不上。');
  for (const item of manifest.files ?? []) {
    if (/[*?[\]]/.test(item)) continue;
    packagePath(packageDir, item, `files 里的 ${item}`);
  }

  // 入口必须已经内联所有依赖：只允许 node: 内建与相对路径。
  const bare = [
    ...readFileSync(entry, 'utf8').matchAll(/^import\s[^;\n]*?from\s+['"]([^'"]+)['"]/gm),
  ]
    .map((match) => match[1])
    .filter((spec) => typeof spec === 'string' && !spec.startsWith('node:') && !spec.startsWith('.'));
  if (bare.length > 0) {
    fail(`入口还有未内联的裸导入：${[...new Set(bare)].join(', ')}。共享 schema / yaml 必须打进产物。`);
  }

  // 从被测包目录解析依赖，保持合并前两个包各自脚本的解析基准。
  const dryMount = createRequire(join(root, 'package.json')).resolve('cortico/extensions/dry-mount.ts');
  const probe = join(work, 'probe.mjs');
  writeFileSync(probe, PROBE, 'utf8');
  const child = spawnSync(
    process.execPath,
    ['--import', 'tsx', probe, pathToFileURL(entry).href, pathToFileURL(dryMount).href, packageDir],
    { cwd: root, encoding: 'utf8' },
  );
  if (child.status !== 0) {
    fail(`干装载子进程退出 ${child.status ?? '未知'}\n--- stdout\n${child.stdout ?? ''}--- stderr\n${child.stderr ?? ''}`);
  }
  process.stdout.write(child.stdout ?? '');
  console.log(`verify:install 通过：${manifest.name ?? '?'}@${manifest.version ?? '?'}`);
  console.log(`  tarball：${tarballs[0]}（${entries.length} 个文件）`);
  console.log(`  入口：${manifest.main}`);
  console.log('  运行期依赖：none（共享 schema 已内联）');
} finally {
  rmSync(work, { recursive: true, force: true });
}
