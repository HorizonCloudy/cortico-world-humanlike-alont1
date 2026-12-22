/** 装订台的展示数据。动作只能由各 World 的面板处理，文案不携带可执行代码。 */
export const DESK_HANDLES = ['now', 'waiting', 'records', 'content', 'settings'] as const
export type DeskHandle = (typeof DESK_HANDLES)[number]
export interface DeskHandleSpec {
  id: DeskHandle
  title: string
  question: string
  plain: string
}

export const DESK_HANDLE_SPECS: readonly DeskHandleSpec[] = [
  { id: 'now', title: '现在', question: '现在要做什么？', plain: '先看眼前这一件。' },
  { id: 'waiting', title: '等你', question: '有什么在等我？', plain: '需要你点头的事都在这里。' },
  { id: 'records', title: '记录', question: '之前做了什么？', plain: '回看结果，核对变动。' },
  { id: 'content', title: '内容', question: '这里装了什么？', plain: '查看内容和能用的功能。' },
  { id: 'settings', title: '设置', question: '还能怎么调？', plain: '检查运行条件和偏好。' },
]

export const DESK_RULES = [
  '一次只亮一张卡。', '主按钮写清动作，先不处理也行。', '先说人话，再给原名。',
  '红色提醒留给等你处理的事。', '操作结果留在记录里。', '重要操作再确认一次。',
  '换个抽屉，未保存的改动还在。', '每次只问一件事。',
] as const

export const DESK_MOMENTS = ['starting', 'empty', 'ok', 'waiting', 'busy', 'locked', 'error', 'done'] as const
export type DeskMomentId = (typeof DESK_MOMENTS)[number]
export interface DeskMomentSpec {
  id: DeskMomentId
  no: string
  lamp: 'on' | 'wait' | 'idle' | 'bad'
  title: string
  line: string
  plain: string
  primary: string
  secondary?: string
}

export const DESK_MOMENT_SPECS: readonly DeskMomentSpec[] = [
  { id: 'starting', no: '01', lamp: 'idle', title: '正在启动', line: '正在读取本机状态。', plain: '等状态读完再操作。', primary: '重新读取' },
  { id: 'empty', no: '02', lamp: 'idle', title: '还没选包', line: '先去内容里看看。', plain: '选好主包后，才会按包里的规则运行。', primary: '去选包', secondary: '先不' },
  { id: 'ok', no: '03', lamp: 'on', title: '运行中', line: '暂时没有需要你处理的事。', plain: '可以回看最近的记录。', primary: '看记录' },
  { id: 'waiting', no: '04', lamp: 'wait', title: '等你处理', line: '有事等你确认。', plain: '一件一件看，也可以稍后处理。', primary: '查看待办', secondary: '先不' },
  { id: 'busy', no: '05', lamp: 'idle', title: '正在处理', line: '等操作结束再刷新。', plain: '不用重复提交。', primary: '刷新' },
  { id: 'locked', no: '06', lamp: 'idle', title: '当前只读', line: '可以查看，写入暂停。', plain: '先查看原因，再决定是否调整设置。', primary: '查看设置' },
  { id: 'error', no: '07', lamp: 'bad', title: '需要检查', line: '最近一次操作有误。', plain: '查看错误详情，处理后刷新。', primary: '重新检查', secondary: '看详情' },
  { id: 'done', no: '08', lamp: 'on', title: '已完成', line: '最近一次操作成功。', plain: '结果已写入记录。', primary: '看记录', secondary: '知道了' },
]

export interface DeskMomentInput {
  mounting: boolean
  busy: boolean
  locked: boolean
  error?: string
  empty: boolean
  waiting: number
  lastReceiptSucceeded?: boolean
}

export function deskMomentFor(input: DeskMomentInput): DeskMomentId {
  if (input.mounting) return 'starting'
  if (input.error) return 'error'
  if (input.locked) return 'locked'
  if (input.busy) return 'busy'
  if (input.waiting > 0) return 'waiting'
  if (input.empty) return 'empty'
  return input.lastReceiptSucceeded ? 'done' : 'ok'
}

export function deskMomentSpec(id: DeskMomentId): DeskMomentSpec {
  return DESK_MOMENT_SPECS.find((item) => item.id === id)!
}

export const DESK_CARD_TIERS = ['A', 'B', 'C'] as const
export type DeskCardTier = (typeof DESK_CARD_TIERS)[number]
export interface DeskCardTierSpec { tier: DeskCardTier; title: string; plain: string; reconfirm: boolean }
export const DESK_CARD_TIER_SPECS: readonly DeskCardTierSpec[] = [
  { tier: 'A', title: '查看', plain: '只读指定范围。', reconfirm: false },
  { tier: 'B', title: '更改', plain: '先核对内容，再确认写入或授权。', reconfirm: true },
  { tier: 'C', title: '单次', plain: '单独确认一次操作，不授予长期权限。', reconfirm: true },
]

export interface DeskCardSpec {
  id: string
  no: number
  tier: DeskCardTier
  title: string
  plain: string
  origin: string
  trigger: string
  preview: string
  result: string
  tags: readonly string[]
  primary: string
  secondary: string
}

const permission = (tier: DeskCardTier, no: number, preview: string, result: string): DeskCardSpec => ({
  id: 'authorize-' + tier, no, tier, title: '确认工具授权', origin: '工具申请', trigger: '工具请求访问',
  plain: preview, preview, result, tags: ['授权', tier + ' 级'], primary: '允许', secondary: '先不',
})

export const DESK_CARDS: readonly DeskCardSpec[] = [
  permission('A', 1, '只读本次指定的范围。', '允许这个会话使用该工具。'),
  permission('B', 2, '工具可能写入、联网或发起联系。', '本次启用期间按授权范围生效。'),
  permission('C', 3, '仅限本会话中该工具的一次调用。', '发放一次使用机会，用过即失效。'),
  { id: 'memory', no: 4, tier: 'B', title: '审核记忆', origin: '记忆审核', trigger: '新增记忆候选', plain: '核对这条记忆是否准确。', preview: '只处理这一条候选。', result: '标记为审核通过。', tags: ['记忆'], primary: '通过审核', secondary: '先不' },
  { id: 'social', no: 5, tier: 'B', title: '审核用语', origin: '社交审核', trigger: '新增用语候选', plain: '核对这个词的含义。', preview: '只处理这一条候选。', result: '按当前范围收录用语。', tags: ['社交'], primary: '收录', secondary: '先不' },
  { id: 'proactive', no: 6, tier: 'B', title: '取消待发意图', origin: '主动联系', trigger: '待发意图', plain: '确认是否取消这次主动联系。', preview: '先不处理时仍沿用原计划。', result: '取消这条待发意图。', tags: ['主动联系'], primary: '取消这次联系', secondary: '先不' },
]

export function deskCardSpec(id: string): DeskCardSpec | undefined {
  return DESK_CARDS.find((item) => item.id === id)
}

export interface DeskTerm { handle: DeskHandle | 'security'; term: string; plain: string; note: string }
function terms(handle: DeskTerm['handle'], entries: [string, string, string][]): DeskTerm[] {
  return entries.map(([term, plain, note]) => ({ handle, term, plain, note }))
}

export const DESK_GLOSSARY: readonly DeskTerm[] = [
  ...terms('now', [
    ['World', '扩展', '把一种能力接进宿主。'],
    ['host', '宿主', '负责加载扩展和保存配置。'],
    ['mount', '挂载', '把选好的模块接到本次运行。'],
    ['enablement', '启用期', '从启动到停用的这段时间。'],
    ['trigger', '触发条件', '决定什么时候用到一条规则。'],
    ['turn', '这一轮', '刚收到的事件和对应的处理过程。'],
    ['snapshot', '当前状态', '刷新时读到的一份信息。'],
    ['writable', '允许写入', '当前实例可以保存变动。'],
  ]),
  ...terms('waiting', [
    ['pending', '待确认', '需要你决定是否同意。'],
    ['grant', '授予权限', '让指定工具在限定范围内使用。'],
    ['revoke', '撤销授权', '收回先前授予的权限。'],
    ['session', '会话', '本次授权绑定的聊天上下文。'],
    ['approve', '审核通过', '接受这一条候选。'],
    ['reject', '拒绝', '明确不接受这项申请。'],
    ['notBefore', '最早时间', '在这个时间之前不会发起联系。'],
    ['expiresAt', '到期时间', '过期后要重新申请。'],
    ['snooze', '先放一放', '保留待办，不改变授权。'],
    ['pairing', '配对', '把当前安装与外部服务关联。'],
  ]),
  ...terms('records', [
    ['receipt', '操作回执', '记录一次调用的处理结果。'],
    ['operationId', '操作编号', '用来识别重试和重复操作。'],
    ['running', '执行中', '操作已开始，还没有最终结果。'],
    ['succeeded', '已完成', '已收到成功结果。'],
    ['failed', '失败', '可查看记录里的具体原因。'],
    ['unknown', '结果未知', '先核对实际状态，再决定是否重试。'],
    ['history', '历史记录', '回看之前的动作和反馈。'],
    ['export', '导出', '复制指定范围的内容到文件。'],
    ['audit', '审计', '核对操作发生的时间与范围。'],
    ['rollback', '回滚', '按保存的快照恢复旧状态。'],
  ]),
  ...terms('content', [
    ['Playbook', '行为包', '把规则、文本和模块放在一起。'],
    ['primary', '主包', '当前组合的基础。'],
    ['extension', '扩展包', '给主包补充模块。'],
    ['module', '模块', '可以单独启用的一项能力。'],
    ['manifest', '清单', '列出包的身份、版本和文件。'],
    ['composition', '组合', '一起运行的一组包。'],
    ['overrides', '覆盖规则', '遇到同名模块时指定用哪一个。'],
    ['requires', '依赖', '这个模块还需要哪些模块。'],
    ['draft', '草稿', '还在工坊里编辑的内容。'],
    ['template', '起稿模板', '一组可复用的起始文件。'],
    ['pin', '钉住', '登记新版后仍保留当前选择。'],
    ['bundle', '单文件包', '把可分享的文件装在一起。'],
  ]),
  ...terms('settings', [
    ['preset', '预设', '一次套用多项设置。'],
    ['panel', '面板', '调整包声明的选项。'],
    ['scope', '范围', '限定读写哪一部分数据。'],
    ['retention', '保留期', '记录在清理前可以保留多久。'],
    ['token', '计量单位', '模型处理文本时用到的单位。'],
    ['static_prefix', '常驻内容', '在启用期内保持稳定的上下文。'],
    ['turn_event', '当轮内容', '本轮条件满足才提供的信息。'],
    ['tool_receipt', '按需内容', '调用工具之后才返回的信息。'],
    ['state', '状态', '模块保存的变量。'],
    ['collection', '数据表', '可以按记录查询的一组数据。'],
  ]),
  ...terms('security', [
    ['baseline', '基线', '上次确认过的运行条件。'],
    ['fingerprint', '内容指纹', '判断文件内容有没有变化。'],
    ['signature', '签名', '核对发布者和文件是否一致。'],
    ['read-only', '只读', '可以查看，不能保存改动。'],
    ['isolation', '隔离级别', '约束代码可以接触的资源。'],
    ['tombstone', '删除标记', '防止删除过的内容被重新导入。'],
    ['permission', '权限', '这项能力被允许做什么。'],
    ['secret', '凭据', '用来验证身份，不能随包分享。'],
  ]),
]

export function deskTermOf(term: string): DeskTerm | undefined {
  return DESK_GLOSSARY.find((entry) => entry.term === term)
}

export interface DeskCopy {
  handles: readonly DeskHandleSpec[]
  cards: readonly DeskCardSpec[]
  tiers: readonly DeskCardTierSpec[]
  moments: readonly DeskMomentSpec[]
  rules: readonly string[]
  glossary: readonly DeskTerm[]
}

export function deskCopy(): DeskCopy {
  return {
    handles: DESK_HANDLE_SPECS, cards: DESK_CARDS, tiers: DESK_CARD_TIER_SPECS,
    moments: DESK_MOMENT_SPECS, rules: DESK_RULES, glossary: DESK_GLOSSARY,
  }
}

/** 仅转发各自 World 已有的面板方法，不能递归转发装订台本身。 */
export function deskCall(table: Readonly<Record<string, readonly string[]>>, args: readonly unknown[]) {
  const [target, method, values] = args
  if (args.length !== 3 || typeof target !== 'string' || target === 'desk' || !Object.hasOwn(table, target)) {
    throw new Error('未知的装订台分区')
  }
  if (typeof method !== 'string' || !table[target]?.includes(method)) throw new Error('未知的装订台分区方法')
  if (!Array.isArray(values)) throw new Error('装订台方法参数必须是数组')
  return { target, method, args: values as unknown[] }
}
