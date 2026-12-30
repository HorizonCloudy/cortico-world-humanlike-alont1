/** 壳内共用的小判定与排序，不依赖宿主。 */
import { createHash } from 'node:crypto';
import { compareCodePoints, type CompositionIssue, type ValidationIssue } from 'humanlike-playbook-schema';

/** 一天的毫秒数：保留期、周快照与半衰期共用这一份，不各写一个魔法数。 */
export const DAY_MS = 86_400_000;

/** 一次性预览与确认令牌的有效期（5 分钟）：过期后必须重新预览或确认。 */
export const TOKEN_TTL_MS = 5 * 60 * 1000;

/** 安装预览和实际加载只展示第一处错误时，也要让作者知道去哪里改。 */
export function firstIssueDetail(issues: readonly ValidationIssue[]): string {
  const first = issues[0];
  if (!first) return '';
  if (!first.remedy) return `：${first.message}`;
  const where = [first.file, first.field].filter(Boolean).join(' · ');
  return `：${where} ${first.message}${first.remedy}`;
}

/** 校验问题压成一行回执。 */
export function issuesText(issues: readonly CompositionIssue[]): string {
  return issues
    .map((issue) => `${issue.code}${issue.field === undefined ? '' : ` ${issue.field}`}：${issue.message}`)
    .join('；');
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 非空字符串，否则 undefined；解析台账/声明共用。 */
export const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

/** 字符串，否则 undefined（宽松：只用来读可缺省字段）。 */
export const optionalString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/** 缺省 → undefined；给了但不是字符串 → null（调用方据此拒绝整份输入）。 */
export const strictOptionalString = (value: unknown): string | undefined | null =>
  value === undefined ? undefined : typeof value === 'string' ? value : null;

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * 压成单行：控制字符与换行折成空格，连续空白合并，首尾去空白。
 * 入库正文、摘要、标签与键字段清洗共用这一份，不各写一套。
 */
export const singleLine = (value: string): string =>
  value
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** 内容摘要：来源指纹、旧档文件与快照比较共用这一份，不在各处各写一遍。 */
export const sha256 = (value: Buffer | string): string =>
  createHash('sha256').update(value).digest('hex');

/**
 * 稳定 JSON：对象键排序后再序列化。
 * 同一内容永远得到同一个字符串，用于去重键、来源指纹与「值变没变」的比较；
 * 不依赖文件或对象里的键顺序。
 */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** 排序比较器的便捷包装：`[...values].sort(byCodePoints)`。 */
export const byCodePoints = (a: string, b: string): number => compareCodePoints(a, b);

/**
 * 经函数读取中止状态：signal.aborted 会被宿主异步改写，
 * 直接比较属性会被 TS 按前一次收窄成恒假。
 */
export const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

type AbortOutcome<T> =
  | { readonly aborted: true }
  | { readonly aborted: false; readonly value: T };

/**
 * 让一个 promise 与中止信号赛跑：信号先到就立即返回「已中止」，不再等它。
 * 输掉的工作仍可能在后台跑完，所以调用方必须按「结果未知」处理，不能重试。
 */
export async function raceAbort<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<AbortOutcome<T>> {
  if (signal === undefined) return { aborted: false, value: await work };
  if (signal.aborted) {
    work.catch(() => {});
    return { aborted: true };
  }
  return await new Promise<AbortOutcome<T>>((resolve, reject) => {
    const onAbort = (): void => {
      // 中止后工作者可能稍后才抛错：提前接住，避免未处理的拒绝。
      work.catch(() => {});
      resolve({ aborted: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve({ aborted: false, value });
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}
