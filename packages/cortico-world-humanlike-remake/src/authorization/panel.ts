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
  /**
   * 当前挂载的全部包（组合下是多个）。给定时待确认列表与确认按整个集合核对：
   * 一个包的请求不会因为另一个包是主包而看不见，也不会被误判成「包已切换」。
   * 省略时退回单包语义（pack）。
   */
  readonly packs?: () => readonly PackIdentity[];
  readonly tools: () => readonly PanelTool[];
  /** 当前包模块声明过的面板键（enabledBy），模块开关面板只列这些。 */
  readonly moduleKeys: () => readonly string[];
  /**
   * 模块开关的最终有效值（含预设矩阵、显式关闭与包面板默认值）。
   * 必填：面板显示的值必须与壳实际挂载判定同源，不能退回另一套简化规则。
   */
  readonly moduleEnabled: (key: string) => boolean;
  /**
   * 模块停用原因（启用时 undefined）：confirm 据此拒绝停用模块的待确认请求。
   * 台账读不了时也返回原因（fail-closed），不把「读不到」当启用。
   */
  readonly moduleBlocked: (moduleId: string) => string | undefined;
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
