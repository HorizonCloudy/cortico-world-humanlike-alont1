/**
 * 语料面板的默认值与读取：工具、附注与面板共用这一份，不各写一套夹取。
 */
import type { PanelPort } from '../../registry.ts';
import { clampBudgetValue, clampRetentionDays } from '../shared.ts';

/** 面板字段的另一份引用，改一处处要同步（tests 会钉住）。 */
export const CORPUS_DEFAULTS = {
  retentionDays: 180,
  promptBudget: 400,
  scene: 'default',
  shared: false,
} as const;

export const CORPUS_RETENTION_MIN = 7;
export const CORPUS_RETENTION_MAX = 3650;
export const CORPUS_BUDGET_MIN = 80;
export const CORPUS_BUDGET_MAX = 1200;

export type CorpusPanelKey =
  | 'corpus.scene'
  | 'corpus.retentionDays'
  | 'corpus.promptBudget'
  | 'corpus.shared';

/** 同包共享开关：只放宽不带主体的包级/群级语料；缺省关。 */
export function sharedOf(panel: PanelPort<CorpusPanelKey> | undefined): boolean {
  return panel?.('corpus.shared') === true;
}

export function retentionOf(panel: PanelPort<CorpusPanelKey> | undefined): number {
  return clampRetentionDays(panel?.('corpus.retentionDays'), CORPUS_DEFAULTS.retentionDays);
}

export function budgetOf(panel: PanelPort<CorpusPanelKey> | undefined): number {
  return clampBudgetValue(
    panel?.('corpus.promptBudget'),
    CORPUS_BUDGET_MIN,
    CORPUS_BUDGET_MAX,
    CORPUS_DEFAULTS.promptBudget,
  );
}
