/**
 * 子模块注册表的类型：两层身份，不合并。
 *
 * - 包侧 ModuleManifest 是数据：来自 Playbook 包，运行期加载，随包版本变化；
 * - 壳内 ModuleRegistration 是静态登记：实现绑定、当轮附注提供者、面板键；
 * - RegisteredModule 是两者的运行期视图：manifest + 登记项 + reads/requires 的规范化视图。
 *
 * 一个模块的身份只在这里描述一次：实现表、附注表、面板键与测试夹具都从这里查，
 * 不再各写一份模块 id 或实现 id。
 */
import type { ModuleManifest } from 'humanlike-playbook-schema';
import type {
  RegisteredImplementation,
  RegisteredTurnNoteProvider,
  TurnNoteProvider,
} from '../registry.ts';

/** 包/模块复合键：同名模块不跨包借用身份（附注、面板、状态命名空间都按它区分）。 */
export type ModuleKey = `${string}/${string}`;

export function moduleKeyOf(packId: string, moduleId: string): ModuleKey {
  return `${packId}/${moduleId}`;
}

/**
 * 壳内静态登记：一个模块的实现与面板身份。
 * 这里不复制包清单的 when/prompt/tools 声明；那些仍是包数据，运行期由 manifest 提供。
 */
export interface ModuleRegistration {
  readonly packId: string;
  readonly moduleId: string;
  /** 本模块绑定的实现 id；每一个都必须在运行期实现表里。 */
  readonly implementationIds: readonly string[];
  /** 模块级附注提供者：只在模块没有任何工具时生效（纯提示词模块）。 */
  readonly moduleNote?: RegisteredTurnNoteProvider;
  /** 工具实现 id → 当轮附注提供者；键必须是本模块登记过的实现。 */
  readonly toolNotes?: ReadonlyMap<string, TurnNoteProvider>;
  /** 模块开关在壳设置 modules 段里的键（通常 <模块 id>.enabled）。 */
  readonly switchKey?: string;
  /** 模块维护面板 id（webUi 声明与 RPC 分派共用）。 */
  readonly panelId?: string;
  /** 模块自己管理的其它面板键（开关与 panelId 之外）。 */
  readonly panelKeys?: readonly string[];
}

/** manifest + 登记项：同一个模块的运行期视图；不写回包清单。 */
export interface RegisteredModule {
  readonly key: ModuleKey;
  readonly packId: string;
  readonly moduleId: string;
  readonly manifest: ModuleManifest;
  readonly implementations: readonly RegisteredImplementation[];
  readonly moduleNote?: RegisteredTurnNoteProvider;
  readonly toolNotes: ReadonlyMap<string, TurnNoteProvider>;
  readonly switchKey?: string;
  readonly panelId?: string;
  readonly panelKeys: readonly string[];
  /** manifest.reads 的规范化视图：缺省是空数组，每次都是新副本。 */
  readonly reads: readonly string[];
  /** manifest.requires 的规范化视图：缺省是空数组，每次都是新副本。 */
  readonly requires: readonly string[];
}
