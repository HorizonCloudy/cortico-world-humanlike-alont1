/** 壳内共用的小判定，不依赖宿主与共享包。 */

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
