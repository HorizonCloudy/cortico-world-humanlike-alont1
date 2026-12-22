import { deskCall, deskCopy, deskMomentFor, type DeskHandle } from 'humanlike-playbook-schema';

export const DESK_PANEL_ID = 'desk';
export const DESK_OWN_METHODS = ['copy', 'snapshot', 'call'] as const;
export const DESK_FORWARD_TABLE = {
  status: ['state'],
  account: ['state', 'ffaStart', 'ffaComplete', 'githubStart', 'githubPoll', 'cancel', 'logout'],
  editor: ['drafts', 'read', 'model', 'validateField', 'validateNode', 'preview', 'save'],
  developer: ['drafts', 'sdk', 'source', 'sourceSave', 'sourceReplace', 'reviewed', 'logs', 'tests', 'signing', 'key', 'sign', 'review'],
} as const;
export const WORKSHOP_PANEL_IDS = Object.keys(DESK_FORWARD_TABLE);
export const DESK_DRAWER_CONTENT: Record<DeskHandle, string> = {
  now: '查看工坊状态与下一步。',
  waiting: '确认制作者身份，管理登录。',
  records: '查看源码、测试记录和签名打包工具。',
  content: '编辑草稿，预览并保存改动。',
  settings: '检查工坊状态和草稿目录。',
};

export const isDeskPanel = (panel: string): boolean => panel === DESK_PANEL_ID;
export const deskForward = (args: unknown[]) => deskCall(DESK_FORWARD_TABLE, args);

export function deskCopyForBrowser() {
  const copy = deskCopy();
  return {
    ...copy,
    handles: copy.handles.map((spec) => ({
      ...spec, plain: DESK_DRAWER_CONTENT[spec.id],
      ...(spec.id === 'waiting' ? { question: '制作者身份怎么设置？' } : {}),
    })),
    moments: copy.moments.map((spec) => {
      if (spec.id === 'ok') return { ...spec, title: '工坊就绪', line: '草稿目录可用。', plain: '打开草稿，可以编辑表单和节点。', primary: '去看草稿' };
      if (spec.id === 'locked') return { ...spec, title: '工坊未启用', plain: '在配置中启用工坊后才能编辑草稿。' };
      if (spec.id === 'error') return { ...spec, line: '草稿目录暂时不可用。' };
      return spec;
    }),
  };
}

interface DeskFacts {
  enabled: boolean;
  draftsRoot: string | null;
  author: string;
  authorSourceLabel: string;
  error?: string;
}

export function deskSnapshot(facts: DeskFacts) {
  const error = facts.error ?? (facts.draftsRoot === null ? '没有可用的草稿目录。' : undefined);
  const moment = deskMomentFor({ mounting: false, busy: false, locked: !facts.enabled, error, empty: false, waiting: 0 });
  return {
    moment,
    facts: { enabled: facts.enabled, error },
    waiting: [],
    why: error ?? (facts.enabled ? '工坊已启用，草稿目录可用。' : '工坊已停用，编辑和签名暂不可用。'),
    drawerContent: DESK_DRAWER_CONTENT,
    footer: `工坊 · ${facts.author || '未填写署名'} · ${facts.authorSourceLabel || '未设置身份'}`,
  };
}
