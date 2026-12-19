/**
 * 制作者身份的本地推导：不联网、不启动进程、不执行任何东西，只读本机已有的配置文件。
 *
 * 顺序（先得先用）：
 * 1. 面板里手填的 worlds.humanlike-workshop.author（由 effectiveAuthor 处理）；
 * 2. 本次运行里登录成功的账户名（GitHub device flow / FFA OIDC，只作可改默认值）；
 * 3. 本机 gh 已登录的账号（~/.config/gh/hosts.yml，Windows 也在 %APPDATA%\GitHub CLI）；
 * 4. git 的 user.name；
 * 5. git 的 user.email 的本地部分；
 * 6. FFA 本地凭据文件里的账号名（ffaLocalAccount；这是本机文件，不是 Hub 登录）。
 *
 * 登录只提供默认值：不覆盖手填配置，登出也不清手填值。本模块自身不联网。
 * 读不到就是空字符串，由导出前检查提示填写，绝不编造一个名字。
 */
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/** 本机推导出来的来源。 */
export type DerivedSource = 'gh' | 'git' | 'ffa' | 'none';

/** 最终来源：手填、本次运行登录的账户，或本机推导。 */
export type AuthorSource = 'config' | 'login' | DerivedSource;

/** 回执与面板显示给用户的中文名。 */
export const AUTHOR_SOURCE_LABELS: Record<AuthorSource, string> = {
  config: '手填',
  login: '已登录账户',
  gh: 'GitHub CLI 账号',
  git: 'git 配置',
  ffa: 'FFA 本地凭据',
  none: '未找到',
};

export interface AuthorIdentity {
  /** 推导出的身份；空字符串表示本机没有任何可读来源。 */
  readonly author: string;
  /** 这个值从哪来，面板与回执可以显示。 */
  readonly source: AuthorSource;
}

export interface IdentityOptions {
  readonly homeDir?: string;
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  /** 本次运行里登录成功的账户名：author 的第二顺位默认值，不覆盖手填配置。 */
  readonly loginAccount?: string;
}

function readIfFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function statOrUndefined(path: string) {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

function unquote(raw: string): string {
  const text = raw.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      const value: unknown = JSON.parse(text);
      if (typeof value === 'string') return value.trim();
    } catch {
      // 落到下面按普通字符串处理。
    }
    return text.slice(1, -1).trim();
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'").trim();
  }
  return text;
}

/**
 * gh 的 hosts.yml：按 host 段收集 user，优先 github.com，其次第一个有账号的 host。
 * oauth_token 等字段一概不读进结果。
 */
function ghAccount(home: string, env: Record<string, string | undefined>): string {
  const paths = [join(home, '.config', 'gh', 'hosts.yml')];
  const appData = env['APPDATA'];
  if (appData !== undefined && appData.trim() !== '') {
    paths.push(join(appData, 'GitHub CLI', 'hosts.yml'));
  }
  for (const path of paths) {
    const text = readIfFile(path);
    if (text === undefined) continue;
    const users = new Map<string, string>();
    let host = '';
    for (const raw of text.split(/\r?\n/)) {
      const trimmed = raw.trim();
      if (trimmed === '' || trimmed.startsWith('#')) continue;
      const indent = raw.length - raw.trimStart().length;
      if (indent === 0) {
        const header = /^([^:#][^:]*):\s*(?:#.*)?$/.exec(trimmed);
        host = header === null ? '' : (header[1] ?? '').trim();
        continue;
      }
      if (host === '') continue;
      const entry = /^user:\s*(.*)$/.exec(trimmed);
      if (entry === null) continue;
      const account = unquote(entry[1] ?? '');
      if (account !== '') users.set(host, account);
    }
    const preferred = users.get('github.com') ?? [...users.values()][0];
    if (preferred !== undefined && preferred !== '') return preferred;
  }
  return '';
}

interface MutableGitIdentity {
  name?: string;
  email?: string;
}

interface ConfigContext {
  readonly home: string;
  readonly cwd: string;
  /** 工作树的真实 git 目录：`.git` 是文件时指向 gitdir。 */
  readonly gitDir?: string;
}

/** `.git` 可能是目录，也可能是文件（worktree / submodule 指向真正的 gitdir）。 */
function gitDirOf(cwd: string, env: Record<string, string | undefined>): string | undefined {
  const fromEnv = env['GIT_DIR'];
  if (fromEnv !== undefined && fromEnv.trim() !== '') return resolve(cwd, fromEnv.trim());
  const dotGit = join(cwd, '.git');
  const stats = statOrUndefined(dotGit);
  if (stats?.isDirectory()) return dotGit;
  if (stats?.isFile()) {
    const text = readIfFile(dotGit) ?? '';
    const match = /^gitdir:[ \t]*(.+)$/m.exec(text);
    const target = match?.[1]?.trim();
    if (target !== undefined && target !== '') return resolve(cwd, target);
  }
  return undefined;
}

/** worktree 的 gitdir 里可能只有一个 commondir 指针：配置通常在主仓库的 common dir。 */
function commonGitDir(gitDir: string): string {
  const text = readIfFile(join(gitDir, 'commondir'));
  const target = text?.trim() ?? '';
  return target === '' ? gitDir : resolve(gitDir, target);
}

/** git 会读的配置文件，按优先级从低到高：全局 → XDG → 仓库（common → worktree）。 */
function gitConfigFiles(
  home: string,
  gitDir: string | undefined,
  env: Record<string, string | undefined>,
): string[] {
  const xdg = env['XDG_CONFIG_HOME'];
  const files = [
    join(home, '.gitconfig'),
    join(xdg === undefined || xdg.trim() === '' ? join(home, '.config') : xdg, 'git', 'config'),
  ];
  if (gitDir !== undefined) {
    const common = commonGitDir(gitDir);
    files.push(join(common, 'config'), join(gitDir, 'config'));
  }
  const seen = new Set<string>();
  return files.filter((file) => {
    const key = resolve(file);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function includePath(value: string, base: string, home: string): string {
  const text = value.trim();
  if (text === '~') return home;
  if (text.startsWith('~/') || text.startsWith('~\\')) return join(home, text.slice(2));
  return isAbsolute(text) ? text : resolve(base, text);
}

/** gitdir 条件的只读匹配：支持精确、目录前缀与末尾 `**`；其它条件（onbranch 等）不猜。 */
function includeConditionMatches(condition: string, ctx: ConfigContext): boolean {
  const match = /^(gitdir(?:\/i)?):(.*)$/i.exec(condition.trim());
  if (match === null) return false;
  const insensitive = (match[1] ?? '').toLowerCase() === 'gitdir/i';
  let pattern = (match[2] ?? '').trim();
  if (pattern.startsWith('~/') || pattern.startsWith('~\\')) {
    pattern = join(ctx.home, pattern.slice(2));
  } else if (!isAbsolute(pattern)) {
    pattern = resolve(ctx.cwd, pattern);
  }
  const prefix = pattern.endsWith('/') || pattern.endsWith('/**');
  const normalize = (value: string): string =>
    value.replace(/\\/g, '/').replace(/\/+$/, '');
  // Windows 路径本身不区分大小写；其它平台只在 /i 条件下令大小写不敏感。
  const fold = (value: string): string =>
    insensitive || process.platform === 'win32' ? value.toLowerCase() : value;
  const expected = fold(normalize(prefix ? pattern.replace(/\/\*\*$/, '') : pattern));
  const actual = fold(normalize(ctx.gitDir ?? join(ctx.cwd, '.git')));
  return prefix ? actual === expected || actual.startsWith(`${expected}/`) : actual === expected;
}

/**
 * 读一个 git 配置文件和它 include / includeIf 进来的文件。
 * 后读到的值覆盖先读到的（与 git 一致）；循环 include 用 seen 截断，深度也有上限。
 */
function applyGitConfig(
  path: string,
  state: MutableGitIdentity,
  ctx: ConfigContext,
  seen: Set<string>,
  depth: number,
): void {
  if (depth > 10) return;
  const key = resolve(path);
  if (seen.has(key)) return;
  seen.add(key);
  const text = readIfFile(path);
  if (text === undefined) return;

  let section = '';
  let condition = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header !== null) {
      const inner = (header[1] ?? '').trim();
      const quoted = /^([^\s"]+)\s+"([^"]*)"$/.exec(inner);
      section = (quoted?.[1] ?? inner.split(/\s+/)[0] ?? '').toLowerCase();
      condition = quoted?.[2] ?? '';
      continue;
    }
    const entry = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/.exec(line);
    if (entry === null) continue;
    const name = (entry[1] ?? '').toLowerCase();
    const value = unquote(entry[2] ?? '');
    if (section === 'include' && name === 'path') {
      applyGitConfig(includePath(value, dirname(path), ctx.home), state, ctx, seen, depth + 1);
      continue;
    }
    if (section === 'includeif' && name === 'path') {
      if (includeConditionMatches(condition, ctx)) {
        applyGitConfig(includePath(value, dirname(path), ctx.home), state, ctx, seen, depth + 1);
      }
      continue;
    }
    if (section !== 'user' || value === '') continue;
    if (name === 'name') state.name = value;
    else if (name === 'email') state.email = value;
  }
}

function gitIdentity(
  home: string,
  cwd: string,
  env: Record<string, string | undefined>,
): MutableGitIdentity {
  const gitDir = gitDirOf(cwd, env);
  const ctx: ConfigContext = { home, cwd, ...(gitDir === undefined ? {} : { gitDir }) };
  const state: MutableGitIdentity = {};
  const seen = new Set<string>();
  for (const file of gitConfigFiles(home, gitDir, env)) {
    applyGitConfig(file, state, ctx, seen, 0);
  }
  return state;
}

/** FFA 没有统一的标准凭据路径：只探测约定位置，有就只读账号名，没有就留空。 */
function ffaLocalAccount(home: string): string {
  const paths = [join(home, '.config', 'ffa', 'credentials.json'), join(home, '.ffa', 'credentials.json')];
  for (const path of paths) {
    const text = readIfFile(path);
    if (text === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    for (const key of ['account', 'handle', 'username', 'user']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim() !== '') return value.trim();
    }
  }
  return '';
}

/** 从本机可读的配置推导身份；任何来源都读不到时返回空字符串。 */
export function deriveLocalIdentity(options: IdentityOptions = {}): AuthorIdentity {
  const home = options.homeDir ?? homedir();
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;

  const gh = ghAccount(home, env);
  if (gh !== '') return { author: gh, source: 'gh' };

  const git = gitIdentity(home, cwd, env);
  if (git.name !== undefined && git.name !== '') return { author: git.name, source: 'git' };
  const emailLocal = git.email?.split('@')[0]?.trim() ?? '';
  if (emailLocal !== '') return { author: emailLocal, source: 'git' };

  const ffa = ffaLocalAccount(home);
  if (ffa !== '') return { author: ffa, source: 'ffa' };

  return { author: '', source: 'none' };
}

/**
 * 手填值优先；为空才用登录账户；再为空才去本机推导。
 * 登出只清登录状态，手填值一直原样保留。
 */
export function effectiveAuthor(configured: string, options: IdentityOptions = {}): AuthorIdentity {
  const trimmed = configured.trim();
  if (trimmed !== '') return { author: trimmed, source: 'config' };
  const loggedIn = options.loginAccount?.trim() ?? '';
  if (loggedIn !== '') return { author: loggedIn, source: 'login' };
  return deriveLocalIdentity(options);
}
