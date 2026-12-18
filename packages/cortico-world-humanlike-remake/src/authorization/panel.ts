/**
 * 授权面板的对外契约：面板 id、工具清单、面板环境与导出包形状。
 * 方法分派在 AuthorizationService.invoke 里；这里只放面板两端共用的类型与常量。
 */
import type { AuthLevel } from './levels.ts';
import type { PackIdentity } from '../identity.ts';

/** 授权面板 id；测试与浏览器端产物都引用这一份。 */
export const AUTHORIZATION_PANEL = 'authorization';

/** 面板可见的一个已挂载工具。 */
export interface PanelTool {
  readonly moduleId: string;
  readonly toolId: string;
  readonly level: AuthLevel;
  readonly description: string;
  readonly permissions: readonly string[];
}

/** 面板方法能看到的宿主事实；写方法前必须过 assertWritable。 */
export interface PanelEnvironment {
  readonly pack: () => PackIdentity | undefined;
  readonly tools: () => readonly PanelTool[];
  /** 当前包模块声明过的面板键（enabledBy），模块开关面板只列这些。 */
  readonly moduleKeys: () => readonly string[];
  /**
   * 当前包面板字段声明的默认值（键 → default）。
   * 设置文件里没写过该键时用它判定开关；例如 real.enabled 默认 false。
   */
  readonly moduleDefaults: () => ReadonlyMap<string, unknown>;
  /** 写权不在本世界时抛错。 */
  readonly assertWritable: () => void;
}

/** A 级授予的参数：范围必须显式给会话，不默认全放行。 */
export interface AGrantInput {
  readonly toolId: string;
  readonly sessionId: string;
  readonly ttlMs?: number;
}

/** 导出/备份包：设置文件与待确认队列各一份。 */
export interface AuthorizationExport {
  readonly version: 1;
  readonly exportedAt: string;
  readonly settings: unknown;
  readonly pending: unknown;
}
