/**
 * 模块状态存储：预审实现唯一可写的持久化位置。
 *
 * 位置：<dataDir>/humanlike-remake/state/<包 id>/<模块 id>/<名>.json。
 * - 按包 id（不含版本）分层：包升级沿用同一份档案，卸载包也不删档（规范的数据布局）。
 * - 每个实现只拿到自己模块的命名空间，读不到别的包或别的模块的状态。
 * - 写入前过写权守卫（旧世界持有时拒绝），且由调用方把中止信号并进守卫：
 *   中止后不再产生副作用。
 * - 文件名是固定的小写标识（如 bonds、mind），实现不拿用户输入拼路径。
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { PACK_ID_PATTERN } from 'humanlike-playbook-schema';
import { readJsonFile, writeJsonFile } from './io.ts';

/**
 * 模块状态命名空间：<包 id>/<模块 id>。
 * 两段都复用共享的 PACK_ID_PATTERN（与包、模块 id 的校验同一条规则），
 * 不另写一份字符集；不合法就抛错，不让实现拿到带路径分隔符的命名空间。
 */
export function moduleNamespace(packId: string, moduleId: string): string {
  for (const [what, value] of [
    ['包 id', packId],
    ['模块 id', moduleId],
  ] as const) {
    if (!PACK_ID_PATTERN.test(value)) {
      throw new Error(`模块状态命名空间的${what}不合法：${JSON.stringify(value)}`);
    }
  }
  return `${packId}/${moduleId}`;
}

/**
 * 交给实现的状态面：只读/写自己的命名空间，不暴露目录与宿主。
 * read 在文件不存在时返回 undefined；文件损坏时抛出原因，不静默当作空。
 */
export interface ImplementationState {
  read(name: string): unknown;
  write(name: string, value: unknown): void;
  /** 删除一份状态（可选：只读视图不实现它，按作用域视图据此判断能不能真删）。 */
  remove?(name: string): void;
}

/** 写状态前的守卫：返回原因即拒写（写权不在本世界、调用已中止时由壳传入）。 */
export type StateWriteGuard = () => string | undefined;

export class ModuleStateStore implements ImplementationState {
  /** 本模块的状态目录；只用于诊断与测试断言，不交给实现。 */
  private readonly dir: string;
  private readonly guard: StateWriteGuard;

  constructor(rootDir: string, packId: string, moduleId: string, guard: StateWriteGuard) {
    this.dir = join(rootDir, ...moduleNamespace(packId, moduleId).split('/'));
    this.guard = guard;
  }

  private pathOf(name: string): string {
    if (!PACK_ID_PATTERN.test(name)) {
      throw new Error(`模块状态名不合法：${JSON.stringify(name)}`);
    }
    return join(this.dir, `${name}.json`);
  }

  read(name: string): unknown {
    const read = readJsonFile(this.pathOf(name));
    if (read.ok) return read.value;
    if (read.missing) return undefined;
    throw new Error(read.reason);
  }

  write(name: string, value: unknown): void {
    const blocked = this.guard();
    if (blocked !== undefined) throw new Error(`写模块状态被拒：${blocked}`);
    writeJsonFile(this.pathOf(name), value);
  }

  /** 删除一份状态：与写入同一道守卫；文件不存在不算失败。 */
  remove(name: string): void {
    const blocked = this.guard();
    if (blocked !== undefined) throw new Error(`删除模块状态被拒：${blocked}`);
    rmSync(this.pathOf(name), { force: true });
  }
}
