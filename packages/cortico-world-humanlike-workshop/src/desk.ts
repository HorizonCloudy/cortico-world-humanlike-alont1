/**
 * 工坊的装订台：五个抽屉的转发允许表与台面快照。
 *
 * 工坊是另一个 World，宿主另给一页，所以它自己一张台面，用同一套原件与把手名。
 * 转发只收原 4 个内部面板 id，方法名取自各自的分派表；写操作仍走工坊自己的判据。
 *
 * 工坊没有授权台账，也没有后台队列：登录同意与未保存改动都是浏览器端的当轮状态，
 * 所以后端给的「等你」队列是空的，不假造一个。
 */
import {
  DESK_HANDLE_SPECS,
  deskCopy,
  deskMomentFor,
  deskMomentSpec,
  type DeskCopy,
  type DeskMomentId,
  type DeskMomentSpec,
} from 'humanlike-playbook-schema'

/** 原 4 个内部面板 id。 */
export const WORKSHOP_PANEL_IDS = ['status', 'account', 'editor', 'developer'] as const

/** 五个抽屉面板 id，与壳同一组。 */
export const DESK_PANEL_IDS: readonly string[] = DESK_HANDLE_SPECS.map((item) => item.panelId)

/** 宿主只声明这一个面板，与壳同 id。换抽屉由台面的墨绿把手条负责。 */
export const DESK_PANEL_ID = 'desk'

export function isDeskPanel(panel: string): boolean {
  // 五个旧抽屉 id 也认：它们不再对宿主声明，但仍不许被当成转发目标。
  return panel === DESK_PANEL_ID || DESK_PANEL_IDS.includes(panel)
}

export const DESK_OWN_METHODS = ['copy', 'snapshot', 'call'] as const

/** 各面板方法名，与 world.ts 的分派一一对应，测试钉住两个方向。 */
export const STATUS_PANEL_METHODS = ['state'] as const
export const ACCOUNT_PANEL_METHODS = [
  'state',
  'ffaStart',
  'ffaComplete',
  'githubStart',
  'githubPoll',
  'cancel',
  'logout',
] as const
export const EDITOR_PANEL_METHODS = [
  'drafts',
  'read',
  'model',
  'validateField',
  'validateNode',
  'preview',
  'save',
  'mixSource',
  'mixFusion',
  'mixHistory',
  'mixArchiveHistory',
  'mixPreview',
  'mixApply',
  'mixUndo',
  'mixExport',
] as const
export const DEVELOPER_PANEL_METHODS = [
  'drafts',
  'sdk',
  'source',
  'sourceSave',
  'sourceReplace',
  'reviewed',
  'logs',
  'tests',
  'signing',
  'key',
  'sign',
  'review',
] as const

export const DESK_FORWARD_TABLE: Readonly<Record<string, readonly string[]>> = {
  status: STATUS_PANEL_METHODS,
  account: ACCOUNT_PANEL_METHODS,
  editor: EDITOR_PANEL_METHODS,
  developer: DEVELOPER_PANEL_METHODS,
}

/** 每个抽屉收进来的原分区。四个面板一个都没丢。 */
export const DESK_DRAWER_CONTENT: Readonly<Record<string, string>> = {
  now: '收进来：台面状态行、唯一亮着的卡、压着的其余卡、底栏（草稿目录 / 制作者身份）。',
  waiting: '收进来：工坊 › 账户（登录同意、FFA 授权链接、GitHub 设备码、轮询、登出）。',
  records: '收进来：工坊 › 开发者模式（日志摘要、签名结果、静态测试、审核准备）。',
  content: '收进来：工坊 › 表单、节点与混搭（编辑、校验、预览、保存、混搭撤销、纯数据导出）。',
  settings: '收进来：工坊 › 状态（启用状态、草稿目录、制作者身份、共享实现）。',
}

export interface DeskForward {
  readonly target: string
  readonly method: string
  readonly args: unknown[]
}

export function deskForward(args: readonly unknown[]): DeskForward {
  if (args.length !== 3) throw new Error('call 需要三个参数：目标面板、方法名、参数数组')
  const target = args[0]
  const method = args[1]
  const payload = args[2]
  if (typeof target !== 'string' || target === '') throw new Error('call 的目标面板必须是非空字符串')
  if (isDeskPanel(target)) throw new Error(`call 不能转发到抽屉自身：${target}`)
  const allowed = DESK_FORWARD_TABLE[target]
  if (allowed === undefined) throw new Error(`call 的目标面板不在允许表内：${target}`)
  if (typeof method !== 'string' || method === '') throw new Error('call 的方法名必须是非空字符串')
  if (!allowed.includes(method)) throw new Error(`call 的方法不在 ${target} 的允许表内：${method}`)
  if (!Array.isArray(payload)) throw new Error('call 的参数必须是数组')
  return { target, method, args: [...payload] }
}

/** 工坊判时刻要的事实，全部来自已有的 state()。 */
export interface DeskFacts {
  readonly enabled: boolean
  readonly draftsRoot: string | null
  readonly author: string
  readonly authorSourceLabel: string
  readonly error?: string
}

export interface DeskSnapshot {
  readonly moment: DeskMomentId
  readonly spec: DeskMomentSpec
  readonly why: string
  readonly waiting: readonly never[]
  readonly facts: DeskFacts
  readonly footer: string
  readonly drawerContent: Readonly<Record<string, string>>
}

export function deskWhy(moment: DeskMomentId, facts: DeskFacts): string {
  switch (moment) {
    case 'locked':
      return '工坊已停用（worlds.humanlike-workshop.enabled=false）'
    case 'error':
      return facts.error ?? '草稿目录读不到'
    case 'empty':
      return '草稿目录还没建立'
    case 'waiting':
      return '有事等你点头'
    case 'busy':
      return '正在读草稿'
    case 'starting':
      return '正在挂载工坊'
    case 'done':
      return '最近一次保存成功'
    case 'ok':
      return '工坊已启用，草稿目录可读写'
  }
}

export function deskSnapshot(facts: DeskFacts): DeskSnapshot {
  const moment = deskMomentFor({
    hasPack: facts.draftsRoot !== null,
    mounting: false,
    pendingCount: 0,
    busy: false,
    lastReceiptSucceeded: false,
    hasError: facts.error !== undefined && facts.error !== '',
    locked: !facts.enabled,
  })
  return {
    moment,
    spec: deskMomentSpec(moment),
    why: deskWhy(moment, facts),
    waiting: [],
    facts,
    footer:
      facts.draftsRoot === null
        ? '草稿目录不可用 · 本机运行 · 不联网 · 不调模型'
        : `草稿目录 ${facts.draftsRoot} · 制作者 ${facts.author || '未填'}（${facts.authorSourceLabel}） · 本机运行 · 不联网 · 不调模型`,
    drawerContent: DESK_DRAWER_CONTENT,
  }
}

export function deskCopyForBrowser(): DeskCopy {
  return deskCopy()
}
