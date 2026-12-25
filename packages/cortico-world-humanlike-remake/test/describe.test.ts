/**
 * describe 产物的跨平台行尾（审查 M84）。
 *
 * 提示词原文按磁盘字节读入：Windows 上 core.autocrlf=true 的检出会把 env.md 变成
 * CRLF。生成脚本必须归一化后再序列化，否则同一份源码在两种检出下产出不同的
 * describe.json，整文件一致性测试会误报漂移。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('describe：CRLF 检出的提示词生成与 LF 相同的产物', (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const workspace = fileURLToPath(new URL('../../../', import.meta.url));
  const fixture = mkdtempSync(join(tmpdir(), 'humanlike-remake-describe-test-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  cpSync(join(root, 'src'), join(fixture, 'src'), { recursive: true });
  cpSync(join(root, 'package.json'), join(fixture, 'package.json'));
  mkdirSync(join(fixture, 'scripts'));
  cpSync(join(root, 'scripts', 'describe.ts'), join(fixture, 'scripts', 'describe.ts'));
  // 逐个软链到真实目录：pnpm 的 node_modules 里是相对软链，整目录 junction 会解错。
  mkdirSync(join(fixture, 'node_modules'));
  const links: [string, string][] = [
    ['tsx', join(workspace, 'node_modules', 'tsx')],
    ['cortico', join(workspace, 'node_modules', 'cortico')],
    ['humanlike-playbook-schema', join(root, 'node_modules', 'humanlike-playbook-schema')],
  ];
  for (const [name, target] of links) {
    symlinkSync(realpathSync(target), join(fixture, 'node_modules', name), 'junction');
  }

  const generate = (): string => {
    // 单跑 6.6 秒。96 个忙线程下整用例两次 generate 合计 184 秒，最坏 341 秒（文件 354 秒，墙钟 406 秒）。
    // 480 秒按整用例最坏 341 秒只有 1.4 倍，偏薄。timeout 按单次 generate 计，即使单次占满 341 秒，720 秒仍留 2.1 倍，对旧 60 秒留 12 倍，并保留超时以暴露真挂死。
    execFileSync(process.execPath, ['--import', 'tsx', 'scripts/describe.ts'], {
      cwd: fixture,
      timeout: 720_000,
    });
    return readFileSync(join(fixture, 'describe.json'), 'utf8');
  };
  const promptFile = join(fixture, 'src', 'prompts', 'env.md');
  const lines = ['跨平台提示词第一行', '跨平台提示词第二行', ''];
  writeFileSync(promptFile, lines.join('\n'));
  const lf = generate();
  const describe = JSON.parse(lf) as { prompts: { key: string; content: string }[] };
  assert.equal(
    describe.prompts.find((prompt) => prompt.key === 'worlds.humanlike-remake.envPrompt')?.content,
    lines.join('\n'),
  );

  writeFileSync(promptFile, lines.join('\r\n'));
  assert.equal(generate(), lf);
});
/** 脚本里的命令 → 提供它的包：只列本仓脚本真的用到的三个。 */
const BIN_OWNER: Record<string, string> = { esbuild: 'esbuild', tsx: 'tsx', tsc: 'typescript' };

test('脚本调用的构建器都在本包 devDependencies 里：过滤安装也能 prepack（审查 L31）', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const declared = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
  ]);
  const missing = [];
  for (const [name, script] of Object.entries(pkg.scripts ?? {})) {
    for (const segment of String(script).split('&&')) {
      const bin = segment.trim().split(/\s+/)[0];
      const owner = BIN_OWNER[bin];
      if (owner !== undefined && !declared.has(owner)) missing.push(`${name} → ${bin}`);
    }
  }
  assert.deepEqual(missing, [], '根目录的 .bin 不算：单包安装与 --filter 安装都要能跑');
});
