/**
 * 装订台：五个抽屉面板的转发允许表、时刻判定与「等你」队列。
 *
 * 宿主把 ctx.invoke 硬绑当前面板，所以抽屉只能把目标面板与方法名当参数发给自己，
 * 再由壳内部转交 this.invoke(target, method, args)。转发不新增能力面：
 * 能被转到的方法，原来就能被对应面板调用；写权闸、授权闸与模块停用判据仍在原处执行。
 *
 * 允许表只收原 13 个内部面板 id，不收抽屉自身，避免自我转发成环。
 * 方法名从各面板自己的方法表取，不在这里另抄一份名单。
 */
import {
  DESK_HANDLE_SPECS,
  deskCopy,
  deskMomentFor,
  deskMomentSpec,
  type DeskCopy,
  type DeskMomentId,
  type DeskMomentSpec,
} from 'humanlike-playbook-schema';
import {
  AUTHORIZATION_PANEL,
  LEGACY_IMPORT_METHOD_NAMES,
  PRESET_PANEL_METHOD_NAMES,
} from './authorization/panel.ts';
import { AUTHORIZATION_PANEL_METHODS } from './authorization/service.ts';
import { RECEIPTS_PANEL, RECEIPTS_PANEL_METHODS } from './receipts.ts';
import { PROACTIVE_PANEL, PROACTIVE_PANEL_METHODS } from './proactive/panel.ts';
import { MEMORY_PANEL, memoryPanelMethods } from './implementations/memory/panel.ts';
import { SOCIAL_PANEL, socialPanelMethods } from './implementations/social/panel.ts';
import { EMOTION_PANEL, emotionPanelMethods } from './implementations/emotion/panel.ts';
import { CORPUS_PANEL, corpusPanelMethods } from './implementations/corpus/panel.ts';
import { HUMANIZER_PANEL, HUMANIZER_PANEL_METHODS } from './implementations/humanizer/panel.ts';
import { STATE_PANEL, STATE_PANEL_METHODS } from './declarative-state.ts';
import { COLLECTIONS_PANEL, COLLECTIONS_PANEL_METHODS } from './declarative-collections.ts';
import { PACKS_PANEL, PACKS_PANEL_METHODS } from './packs/panel.ts';
import { FFA_PAIRING_PANEL } from './ffa-pairing/types.ts';
import { FFA_PAIRING_PANEL_METHODS } from './ffa-pairing/panel.ts';
import { PACK_UI_PANEL, PACK_UI_METHODS } from './pack-ui.ts';

/** 五个抽屉面板 id，顺序即台面顺序。 */
export const DESK_PANEL_IDS: readonly string[] = DESK_HANDLE_SPECS.map((item) => item.panelId);

/** 宿主只声明这一个面板。换抽屉由台面的墨绿把手条负责，宿主不再另给一排页签。 */
export const DESK_PANEL_ID = 'desk';

/**
 * 每个抽屉收进来的原分区。原来的 13 个面板一个都没丢，只是按「你问什么」重排。
 * 这份清单进面板 description，操作员在宿主里就能看到去处。
 */
export const DESK_DRAWER_CONTENT: Readonly<Record<string, string>> = {
  now: '收进来：台面状态行、唯一亮着的卡、压着的其余卡、底栏（主包 / 扩展 / 启用期 / 基线）。',
  waiting:
    '收进来：授权 › 待确认（A 级与 B/C 级）、记忆 / 社交 / 情绪 / 口风 › 审核队列、主动联系 › 待发意图、' +
    '授权 › 旧档导入 / 场景与面板 / 安全 / 隔离级别、包管理 › 导入替换 / 卸载 / 组合、' +
    '状态变量与数据集合 › 包级范围写入、FFA 配对 › 确认保存。',
  records:
    '收进来：回执面板、授权 › 已授权 / 迁移 / 模块开关、主动联系 › 最近记录、包管理 › 导入卸载替换台账、' +
    '记忆与语料 › 维护、包界面面板。',
  content: '收进来：包管理 › 已安装包 / 组合 / 导入替换 / 卸载、模板版柜、包界面（沙箱 iframe）。',
  settings:
    '收进来：授权 › 场景与面板 / 成本预览 / 安全 / 隔离级别、记忆 / 社交 / 情绪 / 语料 / 口风 › 设置、' +
    '主动联系限制、状态变量、数据集合、FFA 配对。',
};

export function isDeskPanel(panel: string): boolean {
  // 五个旧抽屉 id 也认：它们不再对宿主声明，但仍不许被当成转发目标。
  return panel === DESK_PANEL_ID || DESK_PANEL_IDS.includes(panel);
}

/** 抽屉自己的方法：读台面文案与快照，以及转发。 */
export const DESK_OWN_METHODS = ['copy', 'snapshot', 'call'] as const;

/**
 * 内部面板 id → 允许转发的方法名。每个名单都取自该面板自己的分派表，
 * 测试逐个断言名单里的方法真能分派、名单外的方法真被拒。
 */
export const DESK_FORWARD_TABLE: Readonly<Record<string, readonly string[]>> = {
  [AUTHORIZATION_PANEL]: [
    ...AUTHORIZATION_PANEL_METHODS,
    ...PRESET_PANEL_METHOD_NAMES,
    ...LEGACY_IMPORT_METHOD_NAMES,
  ],
  [RECEIPTS_PANEL]: RECEIPTS_PANEL_METHODS,
  [PROACTIVE_PANEL]: PROACTIVE_PANEL_METHODS,
  [MEMORY_PANEL]: memoryPanelMethods(),
  [SOCIAL_PANEL]: socialPanelMethods(),
  [EMOTION_PANEL]: emotionPanelMethods(),
  [CORPUS_PANEL]: corpusPanelMethods(),
  [HUMANIZER_PANEL]: HUMANIZER_PANEL_METHODS,
  [STATE_PANEL]: STATE_PANEL_METHODS,
  [COLLECTIONS_PANEL]: COLLECTIONS_PANEL_METHODS,
  [PACKS_PANEL]: PACKS_PANEL_METHODS,
  [FFA_PAIRING_PANEL]: FFA_PAIRING_PANEL_METHODS,
  [PACK_UI_PANEL]: PACK_UI_METHODS,
};

/** 一次转发的目标。args 原样交给壳，不改写、不缓存。 */
export interface DeskForward {
  readonly target: string;
  readonly method: string;
  readonly args: unknown[];
}

/**
 * 校验 call 的三个参数：目标面板 id、方法名、参数数组。
 * 任一不合法就抛错，不退回默认值，也不静默忽略。
 */
export function deskForward(args: readonly unknown[]): DeskForward {
  if (args.length !== 3) throw new Error('call 需要三个参数：目标面板、方法名、参数数组');
  const target = args[0];
  const method = args[1];
  const payload = args[2];
  if (typeof target !== 'string' || target === '') throw new Error('call 的目标面板必须是非空字符串');
  if (isDeskPanel(target)) throw new Error(`call 不能转发到抽屉自身：${target}`);
  const allowed = DESK_FORWARD_TABLE[target];
  if (allowed === undefined) throw new Error(`call 的目标面板不在允许表内：${target}`);
  if (typeof method !== 'string' || method === '') throw new Error('call 的方法名必须是非空字符串');
  if (!allowed.includes(method)) throw new Error(`call 的方法不在 ${target} 的允许表内：${method}`);
  if (!Array.isArray(payload)) throw new Error('call 的参数必须是数组');
  return { target, method, args: [...payload] };
}

/** 「等你」里的一张卡。壳给内容，浏览器只渲染。 */
export interface DeskWaitingItem {
  /** 稳定键：同一件事刷新后还是同一张卡。 */
  readonly key: string;
  /** 决策卡 id（DESK_CARDS 里的一条）。 */
  readonly card: string;
  /** 族名，例如「授权」「主动联系」。 */
  readonly family: string;
  readonly title: string;
  readonly plain: string;
  readonly detail: string;
  /** 盖章与拒绝各自打到哪个内部面板的哪个方法。 */
  readonly panel: string;
  readonly confirmMethod: string;
  readonly confirmArgs: readonly unknown[];
  readonly denyMethod?: string;
  readonly denyArgs?: readonly unknown[];
  /** 次按钮干什么：拒绝走服务端，先不只在本地压到队尾。 */
  readonly secondaryAction: 'deny' | 'snooze';
  readonly at?: string;
}

const RECORD = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const TEXT = (value: unknown, fallback = ''): string =>
  typeof value === 'string' && value !== '' ? value : fallback;

/** 授权待确认 → 卡。A 级用第 1 张，B/C 级用第 2 张。 */
export function authorizationWaiting(pending: readonly unknown[]): DeskWaitingItem[] {
  return pending.map((raw) => {
    const item = RECORD(raw);
    const tool = RECORD(item['tool']);
    const pack = RECORD(tool['pack']);
    const level = TEXT(item['level'], 'C');
    const id = TEXT(item['id']);
    const moduleId = TEXT(tool['moduleId']);
    const toolId = TEXT(tool['toolId']);
    return {
      key: `authorization:${id}`,
      card: level === 'A' ? 'grant-a' : 'grant-bc',
      family: '授权',
      title: `它想调用 ${moduleId}/${toolId}`,
      plain:
        level === 'A'
          ? '只在你和它这一次聊天里用得上，到点自动失效。'
          : '只在这一次调用有效，不会自动放行下一次。',
      detail: `${TEXT(pack['id'])}@${TEXT(pack['version'])} · ${level} 级 · ${TEXT(item['reason'], '没有给理由')}`,
      panel: AUTHORIZATION_PANEL,
      confirmMethod: 'confirm',
      confirmArgs: [id],
      denyMethod: 'deny',
      denyArgs: [id],
      secondaryAction: level === 'A' ? 'snooze' : 'deny',
      at: TEXT(item['createdAt']) || undefined,
    };
  });
}

/** 主动联系待发意图 → 卡（第 4 张：撤销这次）。 */
export function proactiveWaiting(pending: readonly unknown[]): DeskWaitingItem[] {
  return pending.map((raw) => {
    const item = RECORD(raw);
    const pack = RECORD(item['pack']);
    const eventKey = TEXT(item['eventKey']);
    return {
      key: `proactive:${eventKey}`,
      card: 'proactive-cancel',
      family: '主动联系',
      title: '它想主动找你一次',
      plain: '到点才发。撤销后这一次不再发，历史记录保留。',
      detail: `${TEXT(pack['id'])}@${TEXT(pack['version'])} · ${TEXT(item['reason'], '没有给理由')} · 不早于 ${TEXT(item['notBefore'], '无')}`,
      panel: PROACTIVE_PANEL,
      confirmMethod: 'cancel',
      confirmArgs: [eventKey],
      secondaryAction: 'snooze',
      at: TEXT(item['createdAt']) || undefined,
    };
  });
}

/**
 * 审核候选 → 卡（第 3 张）。只有记忆与社交有审核队列；
 * 情绪、口风、语料没有 review 方法，台面不假造它们的队列。
 */
export function reviewWaiting(
  panel: string,
  family: string,
  candidates: readonly unknown[],
): DeskWaitingItem[] {
  return candidates
    .map((raw) => RECORD(raw))
    .filter((item) => TEXT(item['status'], 'pending') === 'pending')
    .map((item) => {
      const id = TEXT(item['id']);
      const term = TEXT(item['term']);
      return {
        key: `${panel}:review:${id}`,
        card: 'review-approve',
        family,
        title: term === '' ? '它想记下一件事' : `它想记下「${term}」`,
        plain: '批准后才进提示词；拒绝后同一个词不再提议。',
        detail: `${TEXT(item['kind'], '候选')} · 置信度 ${String(item['confidence'] ?? '未给')} · ${TEXT(
          item['text'],
          TEXT(item['context'], '没有给正文'),
        )}`,
        panel,
        confirmMethod: 'approve',
        confirmArgs: [id],
        denyMethod: 'reject',
        denyArgs: [id],
        secondaryAction: 'deny',
        at: typeof item['at'] === 'number' ? new Date(item['at']).toISOString() : TEXT(item['at']) || undefined,
      };
    });
}

/** 壳交给台面判定时刻的事实。全部来自已有面板查询，不新增判据。 */
export interface DeskFacts {
  readonly pack?: { readonly id: string; readonly version: string };
  readonly extensions: number;
  readonly enablementId?: string;
  readonly mounting: boolean;
  readonly busy: boolean;
  readonly locked: boolean;
  readonly lockReason?: string;
  readonly error?: string;
  readonly lastReceiptSucceeded: boolean;
  readonly baselineState: string;
  readonly writable: boolean;
}

/** 台面快照：一句话、一个章、一个「为什么」，加上「等你」队列与底栏。 */
export interface DeskSnapshot {
  readonly moment: DeskMomentId;
  readonly spec: DeskMomentSpec;
  readonly why: string;
  readonly waiting: readonly DeskWaitingItem[];
  readonly facts: DeskFacts;
  readonly footer: string;
  readonly drawerContent: Readonly<Record<string, string>>;
}

/**
 * 「为什么是这个状态」：只写壳自己知道的事实，不猜。
 * 顺序与 deskMomentFor 的优先级一致，先命中的那条就是理由。
 */
export function deskWhy(moment: DeskMomentId, facts: DeskFacts, waitingCount: number): string {
  switch (moment) {
    case 'locked':
      return `baseline.state = ${facts.baselineState} · 组合写权${facts.writable ? '可写' : '只读'}${
        facts.lockReason === undefined ? '' : ` · ${facts.lockReason}`
      }`;
    case 'error':
      return facts.error ?? '最近一次操作失败';
    case 'waiting':
      return `待确认队列长度 ${waitingCount}`;
    case 'busy':
      return '维护任务运行中';
    case 'starting':
      return '包清单与模块正在挂载';
    case 'empty':
      return '组合里主包为空 · packs 目录没有启用的包';
    case 'done':
      return '最近一条回执状态 succeeded';
    case 'ok':
      return '没有待确认、没有错误、基线一致';
  }
}

/** 「等你」的四个来源。情绪、口风、语料没有审核队列，所以不在这里。 */
export interface DeskQueues {
  readonly authorization: readonly unknown[];
  readonly proactive: readonly unknown[];
  readonly memoryReview: readonly unknown[];
  readonly socialReview: readonly unknown[];
}

export function deskSnapshot(facts: DeskFacts, queues: DeskQueues): DeskSnapshot {
  const waiting = [
    ...authorizationWaiting(queues.authorization),
    ...reviewWaiting(MEMORY_PANEL, '记忆', queues.memoryReview),
    ...reviewWaiting(SOCIAL_PANEL, '社交', queues.socialReview),
    ...proactiveWaiting(queues.proactive),
  ];
  const moment = deskMomentFor({
    hasPack: facts.pack !== undefined,
    mounting: facts.mounting,
    pendingCount: waiting.length,
    busy: facts.busy,
    lastReceiptSucceeded: facts.lastReceiptSucceeded,
    hasError: facts.error !== undefined && facts.error !== '',
    locked: facts.locked,
  });
  const footer =
    facts.pack === undefined
      ? '没有挂载包 · 本机运行 · 不联网 · 不调模型'
      : `主包 ${facts.pack.id}@${facts.pack.version} · 扩展 ${facts.extensions} 个 · 启用期 ${
          facts.enablementId ?? '未记录'
        } · 启动基线${facts.baselineState === 'ok' ? '与记录一致' : facts.baselineState}`;
  return {
    moment,
    spec: deskMomentSpec(moment),
    why: deskWhy(moment, facts, waiting.length),
    waiting,
    facts,
    footer,
    drawerContent: DESK_DRAWER_CONTENT,
  };
}

/** 台面文案：两个 World 共用共享包那一份，浏览器不另抄。 */
export function deskCopyForBrowser(): DeskCopy {
  return deskCopy();
}