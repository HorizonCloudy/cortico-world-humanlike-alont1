/**
 * World 身份：id 只在这里写一次，配置键、提示词键与数据命名空间都由它拼。
 * npm 包名（cortico-world-humanlike-remake）与 World id（humanlike-remake）是两件事。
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
