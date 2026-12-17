/**
 * World 身份：id 只在这里写一次，配置键、提示词键与数据命名空间都由它拼。
 * npm 包名（cortico-world-humanlike-remake）与 World id（humanlike-remake）是两件事。
 *
 * 包与工具的身份也在这里：台账、待确认队列、授权目标共用同一组形状，
 * 不各自拼一份字符串。
 */

export const WORLD_ID = 'humanlike-remake';

/** 壳在数据目录里的命名空间：<dataDir>/humanlike-remake/。 */
export const DATA_NAMESPACE = WORLD_ID;

/** worlds.<id> 前缀。 */
export const CONFIG_PREFIX = `worlds.${WORLD_ID}`;

/** worlds.<id>.<name> 形式的配置键。 */
export function configKey(name: string): string {
  return `${CONFIG_PREFIX}.${name}`;
}

/** role=envPrompt 的提示词模板键；全仓约定以 .envPrompt 结尾。 */
export const ENV_PROMPT_KEY = `${CONFIG_PREFIX}.envPrompt`;

/* ── 包与工具身份 ───────────────────────────────────────────────── */

/** 一个 Playbook 包的身份：id + 版本。 */
export interface PackIdentity {
  readonly id: string;
  readonly version: string;
}

/** 一个工具绑定的身份：所属包 + 工具 id（模块 id 只用于诊断与面板）。 */
export interface ToolRef {
  readonly pack: PackIdentity;
  readonly toolId: string;
  readonly moduleId?: string;
}

export const packIdentity = (id: string, version: string): PackIdentity => ({ id, version });

export function toolRef(
  pack: PackIdentity,
  toolId: string,
  moduleId?: string,
): ToolRef {
  return { pack, toolId, ...(moduleId === undefined ? {} : { moduleId }) };
}

export const samePack = (a: PackIdentity, b: PackIdentity): boolean =>
  a.id === b.id && a.version === b.version;

export const sameTool = (a: ToolRef, b: ToolRef): boolean =>
  samePack(a.pack, b.pack) && a.toolId === b.toolId;

/** 工具 id 的字符集：键的组件不再靠转义兜底，先在这里限制可写范围。 */
export const TOOL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function toolIdProblem(id: string): string | undefined {
  return TOOL_ID_PATTERN.test(id)
    ? undefined
    : `工具 id 不合法：${JSON.stringify(id)}（须为 1–128 位字母、数字或 . _ -，且以字母或数字开头）`;
}
