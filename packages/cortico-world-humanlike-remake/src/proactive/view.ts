/**
 * 主动联系的展示判定：状态灯与徽标共用一份结论。
 *
 * 判定只读 ProactiveStatus（已经算好的配置、静默、额度与阻塞原因），
 * 不在这里重新解释静默时段或硬限制，避免灯和徽标各判一套。
 */
import type { ProactiveStatus } from './scheduler.ts';

export type ProactiveViewState = 'error' | 'off' | 'quiet' | 'blocked' | 'ready';

export interface ProactiveView {
  readonly state: ProactiveViewState;
  readonly hint: string;
  readonly badgeValue: string;
  readonly badgeTone: 'on' | 'off' | 'plain';
}

export function proactiveView(status: ProactiveStatus): ProactiveView {
  const badgeValue = status.quota.limit === null ? '未知' : `${status.quota.used}/${status.quota.limit}`;
  if (status.ledgerError !== null) {
    return { state: 'error', hint: status.ledgerError, badgeValue, badgeTone: 'off' };
  }
  if (status.configError !== null) {
    return { state: 'error', hint: status.configError, badgeValue, badgeTone: 'off' };
  }
  if (status.config?.enabled !== true) {
    return { state: 'off', hint: '已在配置里关闭', badgeValue, badgeTone: 'off' };
  }
  if (status.quiet === true) {
    return { state: 'quiet', hint: '静默时段内不发送', badgeValue, badgeTone: 'plain' };
  }
  if (status.blockReason !== null) {
    return { state: 'blocked', hint: status.blockReason, badgeValue, badgeTone: 'plain' };
  }
  return {
    state: 'ready',
    hint: `今日已发 ${status.quota.used}/${status.quota.limit ?? '?'}，待发 ${status.pending.length}`,
    badgeValue,
    badgeTone: 'plain',
  };
}
