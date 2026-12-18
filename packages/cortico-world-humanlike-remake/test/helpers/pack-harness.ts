/**
 * 家族包测试夹具的共用骨架：临时数据目录、写权放行的旧世界配置、设置文件、
 * World 实例、假宿主与启停。
 *
 * 各家族包只提供自己的设置种子、宿主替身与额外返回值（见 default-pack / memory-pack），
 * 不各抄一套样板；生命周期与清理只在这里一处。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { HumanlikeRemakeSection } from '../../src/index.ts';
import { HumanlikeRemakeWorld } from '../../src/index.ts';
import type { Clock } from '../../src/clock.ts';
import type { FetchPort } from '../../src/registry.ts';
import { makeFakeHost } from './fake-host.ts';
import type { FakeHost } from './fake-host.ts';
import { tempDir } from './pack.ts';
import { PACKAGE_DIR } from './world.ts';

export interface PackHarness {
  readonly world: HumanlikeRemakeWorld;
  readonly cfg: HumanlikeRemakeSection;
  readonly host: FakeHost;
  readonly dataDir: string;
  readonly botDir: string;
  readonly settingsPath: string;
  readonly stateRoot: string;
}

export interface PackHarnessOptions {
  readonly dataDirPrefix: string;
  readonly botDirPrefix: string;
  readonly cfg: HumanlikeRemakeSection;
  /** 写设置文件（授权、模块开关、面板值）；now 来自注入时钟。 */
  readonly writeSettings: (path: string, now?: Date) => void;
  /** 安装目录；模拟卸载时指向一个没有 packs 的目录。 */
  readonly packageDir?: string;
  readonly clock?: Clock;
  readonly fetch?: FetchPort;
  /** 宿主替身：默认 makeFakeHost()。 */
  readonly host?: FakeHost;
  readonly start?: boolean;
}

/** 旧世界未启用：写权放行。 */
export function writeWritableGate(botDir: string): void {
  writeFileSync(join(botDir, 'config.json'), JSON.stringify({ worlds: { humanlike: { enabled: false } } }));
}

export async function packHarness(t: TestContext, options: PackHarnessOptions): Promise<PackHarness> {
  const dataDir = tempDir(options.dataDirPrefix);
  const botDir = tempDir(options.botDirPrefix);
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(botDir, { recursive: true, force: true });
  });

  mkdirSync(botDir, { recursive: true });
  writeWritableGate(botDir);
  const settingsPath = join(dataDir, 'humanlike-remake', 'settings.json');
  options.writeSettings(settingsPath, options.clock?.wallNow());

  const world = new HumanlikeRemakeWorld({
    cfg: options.cfg,
    botDir,
    dataDir,
    packageDir: options.packageDir ?? PACKAGE_DIR,
    timezone: 'UTC',
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  t.after(async () => {
    await world.stop();
  });

  const host = options.host ?? makeFakeHost();
  if (options.start !== false) await world.start(host);
  return {
    world,
    cfg: options.cfg,
    host,
    dataDir,
    botDir,
    settingsPath,
    stateRoot: join(dataDir, 'humanlike-remake', 'state'),
  };
}
