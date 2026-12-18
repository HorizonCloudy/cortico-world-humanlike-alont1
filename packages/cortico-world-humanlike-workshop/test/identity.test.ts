/**
 * 身份推导（#29）的边角：
 * - 优先级是 gh → git → FFA；
 * - gh hosts.yml 按 host 段取账号，优先 github.com；
 * - git 配置跟随 include / includeIf，`.git` 是文件（worktree）时读真正的 gitdir；
 * - 手填值覆盖本机推导。
 * 全部只读临时目录里的合成配置，不联网、不启动进程。
 */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { deriveLocalIdentity, effectiveAuthor } from '../src/identity.ts';
import { tempDir } from './helpers/draft.ts';

function dirs(t: TestContext): { home: string; cwd: string } {
  const home = tempDir('workshop-home-');
  const cwd = tempDir('workshop-cwd-');
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  return { home, cwd };
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
}

test('本机身份优先级：gh 账号 → git user.name → git email 本地部分 → FFA 凭据', (t) => {
  const { home, cwd } = dirs(t);
  const env = {};
  const options = { homeDir: home, cwd, env };

  assert.deepEqual(deriveLocalIdentity(options), { author: '', source: 'none' });

  write(join(home, '.config', 'ffa', 'credentials.json'), JSON.stringify({ account: 'ffa-user' }));
  assert.deepEqual(deriveLocalIdentity(options), { author: 'ffa-user', source: 'ffa' });

  write(join(home, '.gitconfig'), '[user]\n  email = bob@example.com\n');
  assert.deepEqual(deriveLocalIdentity(options), { author: 'bob', source: 'git' });

  write(join(home, '.gitconfig'), '[user]\n  name = Alice\n  email = alice@example.com\n');
  assert.deepEqual(deriveLocalIdentity(options), { author: 'Alice', source: 'git' });

  write(
    join(home, '.config', 'gh', 'hosts.yml'),
    'github.com:\n    user: octocat\n    oauth_token: should-not-leak\n',
  );
  const gh = deriveLocalIdentity(options);
  assert.deepEqual(gh, { author: 'octocat', source: 'gh' });
  assert.equal(JSON.stringify(gh).includes('should-not-leak'), false);
});

test('gh hosts.yml：按 host 段取账号，github.com 优先于其它 host', (t) => {
  const { home, cwd } = dirs(t);
  write(
    join(home, '.config', 'gh', 'hosts.yml'),
    ['ghe.example.com:', '    user: enterprise-user', 'github.com:', '    user: octocat'].join('\n'),
  );
  assert.deepEqual(deriveLocalIdentity({ homeDir: home, cwd, env: {} }), {
    author: 'octocat',
    source: 'gh',
  });
});

test('git include：被 include 的文件里的 user.name 生效', (t) => {
  const { home, cwd } = dirs(t);
  write(join(home, 'work.gitconfig'), '[user]\n  name = Included\n');
  write(join(home, '.gitconfig'), '[include]\n  path = work.gitconfig\n');
  assert.deepEqual(deriveLocalIdentity({ homeDir: home, cwd, env: {} }), {
    author: 'Included',
    source: 'git',
  });
});

test('git includeIf：gitdir 匹配才读，不匹配就忽略', (t) => {
  const { home, cwd } = dirs(t);
  const gitdir = join(cwd, '.git');
  mkdirSync(gitdir, { recursive: true });
  write(join(home, 'matched.gitconfig'), '[user]\n  name = Matched\n');
  write(join(home, 'unmatched.gitconfig'), '[user]\n  name = Unmatched\n');
  write(
    join(home, '.gitconfig'),
    [
      `[includeIf "gitdir:${gitdir.replace(/\\/g, '/')}/"]`,
      '  path = matched.gitconfig',
      '[includeIf "gitdir:/elsewhere/"]',
      '  path = unmatched.gitconfig',
      '',
    ].join('\n'),
  );
  assert.deepEqual(deriveLocalIdentity({ homeDir: home, cwd, env: {} }), {
    author: 'Matched',
    source: 'git',
  });
});

test('git 工作树：.git 是文件时跟随 gitdir 读配置', (t) => {
  const { home, cwd } = dirs(t);
  const worktreeGitDir = join(cwd, 'actual-git-dir');
  mkdirSync(worktreeGitDir, { recursive: true });
  write(join(worktreeGitDir, 'config'), '[user]\n  name = Worktree\n');
  writeFileSync(join(cwd, '.git'), `gitdir: ${worktreeGitDir}\n`, 'utf8');
  assert.deepEqual(deriveLocalIdentity({ homeDir: home, cwd, env: {} }), {
    author: 'Worktree',
    source: 'git',
  });
});

test('仓库本地配置覆盖全局；手填覆盖一切', (t) => {
  const { home, cwd } = dirs(t);
  write(join(home, '.gitconfig'), '[user]\n  name = Global\n');
  write(join(cwd, '.git', 'config'), '[user]\n  name = Local\n');
  const options = { homeDir: home, cwd, env: {} };
  assert.deepEqual(deriveLocalIdentity(options), { author: 'Local', source: 'git' });
  assert.deepEqual(effectiveAuthor('  Carol  ', options), { author: 'Carol', source: 'config' });
  assert.deepEqual(effectiveAuthor('', options), { author: 'Local', source: 'git' });
});
