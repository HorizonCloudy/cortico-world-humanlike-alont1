/**
 * idiom-session 样包与合成词典夹具。
 * 词典词条全部来自假宿主的事件库，测试不依赖真实聊天，也不读包外数据。
 *
 * 样包 id 与共享样例 minimalPackFiles()（id idiom-local）刻意不同：共享样例是通用
 * 合规样例，本包是壳内实际分发的演示包，不是它的手抄副本，需求也不同（无 tests 文件、
 * 双注入通道、更详细的提示词与面板说明）。
 */
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { EventEnvelope } from 'cortico/core/types.ts';
import { authorizationKey } from '../../src/index.ts';
import type { ShellSettingsFile } from '../../src/index.ts';
import { event } from './fake-host.ts';
import { PACKAGE_DIR } from './world.ts';

export const IDIOM_PACK_ID = 'idiom-session';
export const IDIOM_PACK_VERSION = '0.1.0';
export const IDIOM_MODULE_ID = 'lookup';
export const IDIOM_TOOL_ID = 'lookup_local';

/** 壳包根（与 world.test 共用同一份）。 */
export const SHELL_PACKAGE_DIR = PACKAGE_DIR;

/** 随包分发的样包目录（只读源）。 */
export const IDIOM_PACK_DIR = join(SHELL_PACKAGE_DIR, 'packs', IDIOM_PACK_ID);

/** 会话夹具：A 与 B 是两个同时存在的会话，发送者键不同。 */
export const SESSION_A = 'sess-a';
export const SENDER_A = 'private:u-a';
export const SESSION_B = 'sess-b';
export const SENDER_B = 'private:u-b';

/** 合成词典：几个词条，键是词，值是释义。 */
export const IDIOM_ENTRIES: Readonly<Record<string, string>> = {
  蓝灯: '指对方突然沉默，屏幕亮着却没人说话。',
  摸鱼: '上班时间做别的事。',
  赛博菩萨: '只转发不原创的人。',
};

/** 词典夹具：每个词条一条外部来信事件，游标从 1 起，归属会话 A。 */
export function dictionaryEvents(): EventEnvelope[] {
  return Object.entries(IDIOM_ENTRIES).map(([term, meaning], index) => ({
    ...event(index + 1, `词典：${term} = ${meaning}`, { sessionKey: SESSION_A }),
    senderKey: SENDER_A,
  }));
}

/** 把样包复制进数据目录的包根，模拟「导入」。返回目标目录。 */
export function installIdiomPack(dataDir: string): string {
  const target = join(dataDir, 'humanlike-remake', 'packs', IDIOM_PACK_ID);
  cpSync(IDIOM_PACK_DIR, target, { recursive: true });
  return target;
}

export interface GrantOptions {
  readonly toolId?: string;
  readonly scope?: string;
  /** 一次写多条授权（例如两个会话）；给了就忽略 scope。 */
  readonly scopes?: readonly string[];
  readonly packVersion?: string;
  /** 面板开关：键是面板键（如 lookup.enabled）。 */
  readonly modules?: Readonly<Record<string, boolean>>;
}

/**
 * 写 A 级授权台账，模拟面板确认。
 * 键由壳的 authorizationKey 生成，文件形状从产品类型 ShellSettingsFile 派生，
 * 测试不另抄一份字段名或拼接规则。
 */
export function writeIdiomGrant(path: string, options: GrantOptions = {}): void {
  const scopes = options.scopes ?? [options.scope ?? `session:${SESSION_A}`];
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000).toISOString();
  const body: ShellSettingsFile = {
    version: 1,
    authorizedTools: scopes.map((scope) => {
      const parts = {
        packId: IDIOM_PACK_ID,
        packVersion: options.packVersion ?? IDIOM_PACK_VERSION,
        toolId: options.toolId ?? IDIOM_TOOL_ID,
        scope,
        level: 'A' as const,
      };
      return { ...parts, key: authorizationKey(parts), grantedAt: now.toISOString(), expiresAt };
    }),
    ...(options.modules === undefined ? {} : { modules: options.modules }),
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(body, null, 2), 'utf8');
}
