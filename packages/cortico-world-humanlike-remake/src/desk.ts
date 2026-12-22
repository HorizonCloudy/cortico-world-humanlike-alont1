/** 装订台只整理已有的面板数据。写入一律回到原面板，由它复核当前状态和授权。 */
import { deskCall, deskCopy, deskMomentFor, deskMomentSpec, type DeskHandle } from 'humanlike-playbook-schema';
import { AUTHORIZATION_PANEL, LEGACY_IMPORT_METHOD_NAMES, PRESET_PANEL_METHOD_NAMES } from './authorization/panel.ts';
import { LEVEL_POLICY } from './authorization/levels.ts';
import { AUTHORIZATION_PANEL_METHODS } from './authorization/service.ts';
import type { BaselineSnapshot } from './baseline.ts';
import { COLLECTIONS_PANEL, COLLECTIONS_PANEL_METHODS } from './declarative-collections.ts';
import { STATE_PANEL, STATE_PANEL_METHODS } from './declarative-state.ts';
import { FFA_PAIRING_PANEL_METHODS } from './ffa-pairing/panel.ts';
import { FFA_PAIRING_PANEL } from './ffa-pairing/types.ts';
import type { PackIdentity } from './identity.ts';
import { CORPUS_PANEL, corpusPanelMethods } from './implementations/corpus/panel.ts';
import { EMOTION_PANEL, emotionPanelMethods } from './implementations/emotion/panel.ts';
import { HUMANIZER_PANEL, HUMANIZER_PANEL_METHODS } from './implementations/humanizer/panel.ts';
import { MEMORY_PANEL, memoryPanelMethods } from './implementations/memory/panel.ts';
import { SOCIAL_PANEL, socialPanelMethods } from './implementations/social/panel.ts';
import { PACK_UI_METHODS, PACK_UI_PANEL } from './pack-ui.ts';
import { PACKS_PANEL, PACKS_PANEL_METHODS } from './packs/panel.ts';
import type { PendingRequest } from './pending.ts';
import { PROACTIVE_PANEL, PROACTIVE_PANEL_METHODS } from './proactive/panel.ts';
import type { ProactiveIntent } from './proactive/types.ts';
import { RECEIPTS_PANEL, RECEIPTS_PANEL_METHODS } from './receipts.ts';
import { isRecord } from './util.ts';

export const DESK_PANEL_ID = 'desk';
export const DESK_PANEL_IDS: readonly string[] = [DESK_PANEL_ID];
export const DESK_OWN_METHODS = ['copy', 'snapshot', 'call'] as const;
export const DESK_FORWARD_TABLE: Readonly<Record<string, readonly string[]>> = {
  [AUTHORIZATION_PANEL]: [...AUTHORIZATION_PANEL_METHODS, ...LEGACY_IMPORT_METHOD_NAMES, ...PRESET_PANEL_METHOD_NAMES],
  [RECEIPTS_PANEL]: RECEIPTS_PANEL_METHODS,
  [PROACTIVE_PANEL]: PROACTIVE_PANEL_METHODS,
  [MEMORY_PANEL]: memoryPanelMethods(),
  [SOCIAL_PANEL]: socialPanelMethods(),
  [EMOTION_PANEL]: emotionPanelMethods(),
  [CORPUS_PANEL]: corpusPanelMethods(),
  [HUMANIZER_PANEL]: HUMANIZER_PANEL_METHODS,
  [FFA_PAIRING_PANEL]: FFA_PAIRING_PANEL_METHODS,
  [PACK_UI_PANEL]: PACK_UI_METHODS,
  [STATE_PANEL]: STATE_PANEL_METHODS,
  [COLLECTIONS_PANEL]: COLLECTIONS_PANEL_METHODS,
  [PACKS_PANEL]: PACKS_PANEL_METHODS,
};
export const isDeskPanel = (panel: string): boolean => panel === DESK_PANEL_ID;
export const deskForward = (args: unknown[]) => deskCall(DESK_FORWARD_TABLE, args);
export const deskCopyForBrowser = deskCopy;

export const DESK_DRAWER_CONTENT: Record<DeskHandle, string> = {
  now: '当前主包、运行状态和下一件待办。',
  waiting: '核对授权和审核队列，管理主动联系、导入、卸载和配对。',
  records: '查看回执、授权、联系记录与已收录的资料。',
  content: '选包、组合、切换模块、查看包的界面和模板。',
  settings: '调整场景、预算、数据保留和外部服务。',
};

export interface DeskFacts {
  pack?: PackIdentity;
  extensions: number;
  families: Readonly<Record<string, string>>;
  enablementId?: string;
  mounting: boolean;
  busy: boolean;
  locked: boolean;
  lockReason?: string;
  error?: string;
  lastReceiptSucceeded: boolean;
  baselineState: BaselineSnapshot['state'];
  writable: boolean;
}

export interface DeskQueues {
  authorization: readonly PendingRequest[];
  proactive: readonly ProactiveIntent[];
  memoryReview: readonly unknown[];
  socialReview: readonly unknown[];
}

interface Slip {
  key: string;
  card: string;
  title: string;
  family: string;
  plain: string;
  detail: string;
  panel: string;
  confirmMethod: string;
  confirmArgs: string[];
}

function addReviews(items: Slip[], panel: 'memory' | 'social', rows: readonly unknown[]): void {
  for (const row of rows) {
    if (!isRecord(row) || typeof row.id !== 'string' || row.status !== 'pending') continue;
    const memory = panel === 'memory';
    const text = memory ? row.text : row.suggestion;
    if (typeof text !== 'string' || (!memory && typeof row.term !== 'string')) continue;
    items.push({
      key: panel + ':' + row.id, card: panel, panel,
      family: memory ? '记忆审核' : '社交审核',
      title: memory ? '这条记忆准确吗？' : `收录「${row.term}」？`,
      plain: text, detail: memory ? '待审核的记忆' : `作用范围 ${row.scope}`,
      confirmMethod: 'approve', confirmArgs: [row.id],
    });
  }
}

export function deskSnapshot(facts: DeskFacts, queues: DeskQueues) {
  const waiting: Slip[] = [];
  for (const req of queues.authorization) {
    if (req.status !== 'pending') continue;
    const scope = req.scope.kind === 'session' ? `会话 ${req.scope.sessionId}` : '本次启用期间';
    const policy = LEVEL_POLICY[req.level];
    const duration = policy.standing
      ? `确认后最长 ${policy.ttlMs / 3_600_000} 小时${policy.survivesRestart ? '，重启后仍有效' : '，重启失效'}`
      : '仅一次，最晚在请求到期时失效';
    const module = req.tool.moduleId === undefined ? '' : '/' + req.tool.moduleId;
    waiting.push({
      key: 'authorization:' + req.id, card: 'authorize-' + req.level, panel: AUTHORIZATION_PANEL,
      family: req.tool.pack.id, title: `允许使用 ${req.tool.toolId}？`, plain: req.reason,
      detail: `${scope} · ${req.tool.pack.id}@${req.tool.pack.version}${module} · ${duration} · 请求截至 ${req.expiresAt}`,
      confirmMethod: 'confirm', confirmArgs: [req.id],
    });
  }
  addReviews(waiting, MEMORY_PANEL, queues.memoryReview);
  addReviews(waiting, SOCIAL_PANEL, queues.socialReview);
  for (const intent of queues.proactive) {
    waiting.push({
      key: 'proactive:' + intent.id, card: 'proactive', panel: PROACTIVE_PANEL, family: intent.pack.id,
      title: '已有一条待发意图', plain: intent.content, detail: intent.reason,
      confirmMethod: 'cancel', confirmArgs: [intent.eventKey],
    });
  }
  const moment = deskMomentFor({ ...facts, empty: !facts.pack && facts.extensions === 0, waiting: waiting.length });
  const footer = facts.pack ? `${facts.pack.id} · ${facts.pack.version} · ${facts.extensions} 个扩展包` : `尚未挂载主包 · ${facts.extensions} 个扩展包`;
  const why = facts.error ?? facts.lockReason ?? (moment === 'waiting'
    ? `待处理 ${waiting.length} 件。${queues.proactive.length ? '主动联系按原计划调度，可在发送前取消。' : ''}`
    : moment === 'ok' ? `${footer}。当前没有待处理请求。` : deskMomentSpec(moment).line);
  return { moment, facts, why, waiting, footer, drawerContent: DESK_DRAWER_CONTENT };
}
