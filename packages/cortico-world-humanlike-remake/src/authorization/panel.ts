/**
 * 授权面板的对外契约：面板 id、工具清单、面板环境与导出包形状。
 * 方法分派在 AuthorizationService.invoke 里；这里只放面板两端共用的类型与常量。
 */
import type { ToolCaller } from 'humanlike-playbook-schema';
import type { AuthLevel } from './levels.ts';
import type { PackIdentity } from '../identity.ts';

/** 授权面板 id；测试与浏览器端产物都引用这一份。 */
export const AUTHORIZATION_PANEL = 'authorization';

/**
 * 由壳自己处理的授权面板方法（预设、面板偏好、安全、隔离与流程事前明示）。
 * 名单只此一份：world.ts 的分派集合与装订台的转发允许表都从这里取。
 */
export const PRESET_PANEL_METHOD_NAMES = [
  'panel',
  // #118 启停意愿：只读视图与开关变更预览（不写盘）。
  'moduleViews',
  'settingsViews',
  'previewModuleChange',
  'previewPreset',
  'applyPreset',
  'undoPreset',
  'setPanelValue',
  'resetPanelValue',
  // 安全区：只读查询与「人工确认后重建基线」。
  'baseline',
  'acceptBaseline',
  // 脚本包隔离级别：只读查询 + 用户显式选择（按包 id + 内容哈希保存）。
  'isolation',
  'setIsolation',
  // 模型与联网能力（#124）：只读声明与用量 + 用户显式允许（按包 id + 内容哈希保存）。
  'capabilities',
  'setCapabilities',
  // 常驻计时器可见性（#159 P1-3）：只读全量枚举 + 一键清除。
  'residentTimers',
  'clearResidentTimer',
  // 自动流程运行包代码的事前明示（#122）：只读查询 + 用户显式确认 / 撤销。
  'flowConsent',
  'setFlowConsent',
] as const;

/** 旧配置与旧档导入的三个方法名。分派表在 world.ts，键按这个联合类型穷尽。 */
export const LEGACY_IMPORT_METHOD_NAMES = [
  'previewLegacyImport',
  'importLegacy',
  'rollbackLegacy',
] as const;

/** 面板可见的一个已挂载工具。 */
export interface PanelTool {
  /** 这个工具属于哪个包：组合下两个包可以有同名工具，授权必须记到对的包上。 */
  readonly pack?: PackIdentity;
  readonly moduleId: string;
  readonly toolId: string;
  readonly level: AuthLevel;
  readonly description: string;
  readonly permissions: readonly string[];
  /**
   * 工具的调用方（显式归一化数组）。授权面板不过滤仅流程工具：
   * 它们照样列出并可授权，界面按这里标注「仅流程」。
   */
  readonly callers: readonly ToolCaller[];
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
  /** 声明这个开关的包（组合下可能是扩展包）；省略时按当前主包写。 */
  readonly moduleOwner?: (key: string) => PackIdentity | undefined;
  /**
   * 模块停用原因（启用时 undefined）：confirm 据此拒绝停用模块的待确认请求。
   * 台账读不了时也返回原因（fail-closed），不把「读不到」当启用。
   */
  readonly moduleBlocked: (moduleId: string) => string | undefined;
  /** 写权不在本世界时抛错。 */
  readonly assertWritable: () => void;
  /** #118 启停感知的模块开关入口：设置后走壳按包声明与依赖重算并一次写入。 */
  readonly moduleChange?: (args: unknown[]) => unknown;
}

/** A 级授予的参数：范围必须显式给会话，不默认全放行。 */
export interface AGrantInput {
  readonly toolId: string;
  /** 同名工具出现在多个包里时必填；只有一处时可省略。 */
  readonly packId?: string;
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
