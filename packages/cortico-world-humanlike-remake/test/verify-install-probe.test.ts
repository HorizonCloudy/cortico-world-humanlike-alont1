/**
 * 干装载探针把警告也当不合格（审查 L33）。
 *
 * 宿主的 dryMountWorld 只把「envPrompt 文件不在包里」记成 warning。漏打 src 的
 * tarball 因此能退出 0，而运行期提示词是空的。这里直接跑 verify-install 写出去的
 * 那段探针原文，用假 dry-mount 分别给出「只有警告」与「全通过」两种报告。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PACKAGE_DIR = fileURLToPath(new URL('../', import.meta.url));
const PACKAGES_DIR = resolve(PACKAGE_DIR, '..');
const SCRIPT = resolve(PACKAGE_DIR, '..', '..', 'scripts', 'verify-install.ts');

/** 从脚本原文里取探针：测的就是它真正写进 probe.mjs 的那段代码。 */
function probeSource(): string {
  const script = readFileSync(SCRIPT, 'utf8');
  const head = 'const PROBE = String.raw`';
  const start = script.indexOf(head);
  assert.ok(start >= 0, '脚本里应有 PROBE 原文');
  const body = start + head.length;
  const end = script.indexOf('\n`;', body);
  assert.ok(end > body, 'PROBE 原文应有结束反引号');
  return script.slice(body, end);
}

interface ProbeRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runProbe(report: { ok: string[]; warnings: string[]; failures: string[] }): ProbeRun {
  const work = mkdtempSync(join(tmpdir(), 'humanlike-probe-'));
  try {
    const probe = join(work, 'probe.mjs');
    writeFileSync(probe, probeSource(), 'utf8');
    const entry = join(work, 'entry.mjs');
    writeFileSync(
      entry,
      "export default { id: 'probe-world', defaults: () => ({}), create: () => ({}) };\n",
      'utf8',
    );
    const dryMount = join(work, 'dry-mount.mjs');
    writeFileSync(
      dryMount,
      `export const dryMountWorld = async () => (${JSON.stringify(report)});\n` +
        "export const fakeWorldContext = () => { throw new Error('这个探针用例不走 preflight'); };\n",
      'utf8',
    );
    const child = spawnSync(
      process.execPath,
      [probe, pathToFileURL(entry).href, pathToFileURL(dryMount).href, work],
      { cwd: PACKAGE_DIR, encoding: 'utf8' },
    );
    return { status: child.status, stdout: child.stdout ?? '', stderr: child.stderr ?? '' };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test('干装载只有警告也退 1：漏打提示词文件不许当成通过（审查 L33）', () => {
  const run = runProbe({ ok: ['入口已注册'], warnings: ['envPrompt 文件不在包里'], failures: [] });
  assert.equal(run.status, 1, `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
  assert.match(run.stderr, /envPrompt 文件不在包里/);
});

test('干装载零警告仍然退 0：门禁没有变成一律失败（审查 L33）', () => {
  const run = runProbe({ ok: ['入口已注册'], warnings: [], failures: [] });
  assert.equal(run.status, 0, `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
  assert.match(run.stdout, /干装载通过：probe-world/);
});

test('两个包的 verify:install 都调用根 scripts 的共享脚本并传入包根', () => {
  for (const name of ['cortico-world-humanlike-remake', 'cortico-world-humanlike-workshop']) {
    const dir = join(PACKAGES_DIR, name);
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const command = manifest.scripts?.['verify:install'] ?? '';
    const match = /^tsx\s+(\S+)\s+\.$/.exec(command);
    assert.ok(match, `${name} 的 verify:install 应调用共享脚本并传入包根：${command}`);
    assert.equal(resolve(dir, match[1]!), SCRIPT);
  }
});