/**
 * 装订台台面文案：五个把手、八个时刻、十九张决策卡、58 词白话词典、八条规则。
 *
 * 两个 World 共用这一份。浏览器端是预构建产物、不能 import 共享包，
 * 所以文案由壳经面板 RPC 下发，浏览器不另抄一份（与下拉选项同一条约定）。
 * 色值不在这里：它在各自的 webui/desk.css 里，两份逐字节相同并有测试钉住。
 */

/** 五个把手，按台面从左到右的顺序。 */
export const DESK_HANDLES = ['now', 'waiting', 'records', 'content', 'settings'] as const

export type DeskHandle = (typeof DESK_HANDLES)[number]

/** 一个把手：回答一个问题，收进若干原分区。 */
export interface DeskHandleSpec {
  readonly id: DeskHandle
  readonly panelId: string
  readonly title: string
  readonly question: string
  readonly plain: string
}

export const DESK_HANDLE_SPECS: readonly DeskHandleSpec[] = [
  {
    id: 'now',
    panelId: 'desk-now',
    title: '现在',
    question: '现在要做什么？',
    plain: '一次只回答一件事。台面上永远只有一张亮着的卡。',
  },
  {
    id: 'waiting',
    panelId: 'desk-waiting',
    title: '等你',
    question: '有什么在等我？',
    plain: '只有这里会主动打断你。红夹子夹出来的都是必须你点头的事。',
  },
  {
    id: 'records',
    panelId: 'desk-records',
    title: '记录',
    question: '做过什么？',
    plain: '你盖过的每个章都留底。能撤销的写着「可以撤销」，不能的写清楚为什么。',
  },
  {
    id: 'content',
    panelId: 'desk-content',
    title: '内容',
    question: '它是什么？',
    plain: '它会的本事全在包里。这里管装什么、装几个、卸掉谁。',
  },
  {
    id: 'settings',
    panelId: 'desk-settings',
    title: '设置',
    question: '其余全部。',
    plain: '这里全是「改完就生效」的开关和数值。每一项都写着不改会怎样。',
  },
]

/** 八个时刻。只有 waiting 会主动打断，其余都是你去看它。 */
export const DESK_MOMENTS = [
  'empty',
  'starting',
  'ok',
  'waiting',
  'busy',
  'done',
  'error',
  'locked',
] as const

export type DeskMomentId = (typeof DESK_MOMENTS)[number]

/** 一个时刻：一句人话、一句白话、一个「为什么」、最多两个动作。 */
export interface DeskMomentSpec {
  readonly id: DeskMomentId
  readonly no: string
  readonly title: string
  readonly line: string
  readonly plain: string
  readonly lamp: 'off' | 'on' | 'wait' | 'bad'
  readonly primary: string
  readonly secondary?: string
  /** 只有 waiting 主动打断。 */
  readonly interrupts: boolean
}

export const DESK_MOMENT_SPECS: readonly DeskMomentSpec[] = [
  {
    id: 'empty',
    no: '01',
    title: '还没内容',
    line: '这个 World 还没装内容包。',
    plain: '它现在是空的，什么都不会做。装一个包，它才有本事。',
    lamp: 'off',
    primary: '装一个包',
    secondary: '先不装',
    interrupts: false,
  },
  {
    id: 'starting',
    no: '02',
    title: '正在启动',
    line: '正在把包读进来。',
    plain: '不用管它。读完了它会自己说一声。',
    lamp: 'off',
    primary: '我不想等',
    interrupts: false,
  },
  {
    id: 'ok',
    no: '03',
    title: '一切正常',
    line: '它在正常运行，没有事要你做。',
    plain: '这是最好的状态。你可以去聊天，剩下的它自己管。',
    lamp: 'on',
    primary: '看看它记了什么',
    interrupts: false,
  },
  {
    id: 'waiting',
    no: '04',
    title: '有事等你',
    line: '有事等你盖章。',
    plain: '它想做的事需要你点头。台面上一次只摆一张。',
    lamp: 'wait',
    primary: '看第一件',
    secondary: '先都不管',
    interrupts: true,
  },
  {
    id: 'busy',
    no: '05',
    title: '正在忙',
    line: '它正在自己干活。',
    plain: '这是它自己在干活，不是卡住了。中途可以停。',
    lamp: 'on',
    primary: '停下来',
    interrupts: false,
  },
  {
    id: 'done',
    no: '06',
    title: '做完了',
    line: '刚才那件事做完了。',
    plain: '结果已经写进记录里。想反悔的话，现在还来得及。',
    lamp: 'on',
    primary: '撤销',
    secondary: '知道了',
    interrupts: false,
  },
  {
    id: 'error',
    no: '07',
    title: '出错了',
    line: '它做不到这件事。',
    plain: '不是你的错。原因原样放在下面。',
    lamp: 'bad',
    primary: '再试一次',
    secondary: '看原文',
    interrupts: false,
  },
  {
    id: 'locked',
    no: '08',
    title: '被锁住',
    line: '启动基线变了，它现在只读。',
    plain: '包的内容和上次记录的不一样。为了安全，它先不写任何东西。',
    lamp: 'bad',
    primary: '核对差异',
    secondary: '先放着',
    interrupts: false,
  },
]

/**
 * 判时刻的输入。壳按当前真实状态填，浏览器不自己判。
 * error 与 locked 各自带原因文本，由壳给，浏览器原样显示。
 */
export interface DeskMomentInput {
  readonly hasPack: boolean
  readonly mounting: boolean
  readonly pendingCount: number
  readonly busy: boolean
  readonly lastReceiptSucceeded: boolean
  readonly hasError: boolean
  readonly locked: boolean
}

/** 优先级：被锁住 > 出错了 > 有事等你 > 正在忙 > 正在启动 > 还没内容 > 做完了 > 一切正常。 */
export function deskMomentFor(input: DeskMomentInput): DeskMomentId {
  if (input.locked) return 'locked'
  if (input.hasError) return 'error'
  if (input.pendingCount > 0) return 'waiting'
  if (input.busy) return 'busy'
  if (input.mounting) return 'starting'
  if (!input.hasPack) return 'empty'
  if (input.lastReceiptSucceeded) return 'done'
  return 'ok'
}

export function deskMomentSpec(id: DeskMomentId): DeskMomentSpec {
  const spec = DESK_MOMENT_SPECS.find((item) => item.id === id)
  // 输入来自 DESK_MOMENTS，找不到就是调用方写错了 id，不静默兜底。
  if (spec === undefined) throw new Error(`未知时刻：${id}`)
  return spec
}

/** 卡片重量三档。它与授权级别 A/B/C 是两套东西，卡面上分别写清楚。 */
export const DESK_CARD_TIERS = ['A', 'B', 'C'] as const

export type DeskCardTier = (typeof DESK_CARD_TIERS)[number]

export interface DeskCardTierSpec {
  readonly tier: DeskCardTier
  readonly title: string
  readonly plain: string
  /** 要不要先预览。 */
  readonly preview: boolean
  /** 盖完能不能撤。 */
  readonly undoable: boolean
  /** 要不要再确认一次。 */
  readonly reconfirm: boolean
}

export const DESK_CARD_TIER_SPECS: readonly DeskCardTierSpec[] = [
  {
    tier: 'A',
    title: '一章就够',
    plain: '点一下就生效，随时能撤。',
    preview: false,
    undoable: true,
    reconfirm: false,
  },
  {
    tier: 'B',
    title: '先看再盖',
    plain: '必须先预览。预览带一次性令牌，刷新就作废。',
    preview: true,
    undoable: true,
    reconfirm: false,
  },
  {
    tier: 'C',
    title: '盖了就回不去',
    plain: '不可撤销，或者要你再确认一次。先看能不能导出。',
    preview: true,
    undoable: false,
    reconfirm: true,
  },
]

/** 一张决策卡：编号、原分区、触发、预览、结果、两个按钮。 */
export interface DeskCardSpec {
  readonly no: number
  readonly id: string
  readonly title: string
  readonly origin: string
  readonly tier: DeskCardTier
  readonly trigger: string
  readonly preview: string
  readonly result: string
  readonly tags: readonly string[]
  readonly primary: string
  readonly secondary: string
}

export const DESK_CARDS: readonly DeskCardSpec[] = [
  {
    no: 1,
    id: 'grant-a',
    title: '授权确认（A 级）',
    origin: '授权 › 待确认',
    tier: 'A',
    trigger: '它想调用一个 A 级工具',
    preview: '不需要预览：这张卡就是全部内容',
    result: '只在这个会话有效，到点自动失效',
    tags: ['可撤销', '到点自动失效'],
    primary: '盖章同意',
    secondary: '先不',
  },
  {
    no: 2,
    id: 'grant-bc',
    title: '授权确认（B/C 级）',
    origin: '授权 › 待确认',
    tier: 'A',
    trigger: '它想调用 B/C 级工具',
    preview: '不需要预览：B/C 级不会自动放行',
    result: '只在这一次调用有效',
    tags: ['可拒绝', '不自动放行'],
    primary: '盖章同意',
    secondary: '拒绝',
  },
  {
    no: 3,
    id: 'review-approve',
    title: '审核候选批准',
    origin: '记忆 / 社交 / 情绪 / 口风 › 审核队列',
    tier: 'A',
    trigger: '它学到一个新说法，想写进说话方式',
    preview: '不需要预览：候选内容就在卡上',
    result: '批准后才进提示词；拒绝后同一个词不再提议',
    tags: ['可拒绝', '拒绝后不再提'],
    primary: '批准',
    secondary: '拒绝',
  },
  {
    no: 4,
    id: 'proactive-cancel',
    title: '撤销待发意图',
    origin: '主动联系 › 待发意图',
    tier: 'A',
    trigger: '它想主动问你一句',
    preview: '不需要预览：到点才发',
    result: '撤销后这一次不再发；历史记录保留',
    tags: ['可再排', '记录保留'],
    primary: '撤销这次',
    secondary: '留着',
  },
  {
    no: 5,
    id: 'grant-revoke',
    title: '撤销授权',
    origin: '授权 › 已授权',
    tier: 'A',
    trigger: '你点了「撤销」',
    preview: '不需要预览',
    result: '立即生效；过期的记录不会再放行',
    tags: ['立即生效', '这条授权不可恢复'],
    primary: '撤销',
    secondary: '算了',
  },
  {
    no: 6,
    id: 'panel-value',
    title: '保存面板偏好',
    origin: '记忆 / 社交 / 情绪 / 语料 › 设置',
    tier: 'A',
    trigger: '你改了一个数值',
    preview: '不需要预览：范围写在输入框旁边',
    result: '保存后立即生效；每一项都能恢复默认',
    tags: ['可恢复默认', '立即生效'],
    primary: '保存',
    secondary: '恢复默认',
  },
  {
    no: 7,
    id: 'preset-switch',
    title: '预设切换',
    origin: '授权 › 场景与面板',
    tier: 'B',
    trigger: '你在下拉里选了另一个预设',
    preview: '预览：新挂载 / 不再挂载 / 工具增删 / 语感影响 / 保留期 / 联网 / 后台',
    result: '确认后保存；可撤销上一次切换',
    tags: ['一次性令牌', '可撤销上次'],
    primary: '确认切换',
    secondary: '先不',
  },
  {
    no: 8,
    id: 'legacy-import',
    title: '旧档导入',
    origin: '授权 › 旧档导入',
    tier: 'B',
    trigger: '你想把旧世界的配置和旧档搬过来',
    preview: '预览：配置映射 / 旧档文件 / 不导入的文件 / 将被覆盖的副本 / 冲突',
    result: '只写新命名空间；可回滚上一次导入',
    tags: ['预览只读', '可回滚'],
    primary: '确认导入',
    secondary: '先不',
  },
  {
    no: 9,
    id: 'pack-import',
    title: '导入包',
    origin: '包管理 › 导入 / 替换',
    tier: 'B',
    trigger: '你贴了包文本 / 路径 / 网址 / FFA 信封',
    preview: '预览：身份 · 权限新增移除扩大缩小 · 工具增删 · 代码文件 · 签名与信任 · 隔离级别',
    result: '装上并重挂载；旧授权按权限差异逐条迁移',
    tags: ['一次性令牌', '授权迁移'],
    primary: '确认安装',
    secondary: '先不',
  },
  {
    no: 10,
    id: 'pack-replace-builtin',
    title: '替换内置包',
    origin: '包管理 › 导入 / 替换',
    tier: 'B',
    trigger: '导入的包和内置包同 id',
    preview: '预览同「导入包」，另外告诉你「这是同 id 内置包」',
    result: '必须先勾「显式替换内置包」再重新预览',
    tags: ['要勾选', '先重新预览'],
    primary: '勾选并重新预览',
    secondary: '算了',
  },
  {
    no: 11,
    id: 'composition-save',
    title: '保存组合',
    origin: '包管理 › 组合',
    tier: 'B',
    trigger: '你改了主包 / 扩展 / 覆盖',
    preview: '预览：受影响的模块与权限',
    result: '写进带 HMAC 的设置档，立即重挂载',
    tags: ['一次性令牌', '立即重挂载'],
    primary: '保存组合',
    secondary: '回退单包',
  },
  {
    no: 12,
    id: 'pack-uninstall',
    title: '卸载包',
    origin: '包管理 › 卸载',
    tier: 'B',
    trigger: '你填了要卸的包 id',
    preview: '预览：会删什么、不会删什么、写权可不可写',
    result: '只删包目录；包数据、授权、回执、替换台账都不删',
    tags: ['只删目录', '数据保留'],
    primary: '确认卸载',
    secondary: '先不',
  },
  {
    no: 13,
    id: 'baseline-rebuild',
    title: '重建启动基线',
    origin: '授权 › 安全',
    tier: 'B',
    trigger: '包清单指纹变了',
    preview: '预览：逐项差异 + 每一项的提示',
    result: '重建后恢复可写；核对前一直只读',
    tags: ['核对差异后', '恢复可写'],
    primary: '确认并重建',
    secondary: '先放着',
  },
  {
    no: 14,
    id: 'ffa-save',
    title: 'FFA 配对保存',
    origin: 'FFA 配对 › 确认保存',
    tier: 'B',
    trigger: '轮询到 approved',
    preview: '预览：只显示主体、服务 id、到期时间',
    result: '凭据写进宿主密钥；面板与回执都不显示令牌',
    tags: ['令牌不外显', '到期需重配'],
    primary: '确认保存',
    secondary: '解除配对',
  },
  {
    no: 15,
    id: 'trust-accept',
    title: '接受新作者公钥',
    origin: '包管理 › 导入 / 替换',
    tier: 'C',
    trigger: '包里带的公钥你第一次见',
    preview: '预览：公钥指纹 + 签名结果',
    result: '接受后固定；以后这个作者的包按它认',
    tags: ['预览后固定', '不可撤销'],
    primary: '接受并固定',
    secondary: '拒绝',
  },
  {
    no: 16,
    id: 'isolation-save',
    title: '隔离级别',
    origin: '授权 › 隔离级别',
    tier: 'C',
    trigger: '包里有代码文件',
    preview: '预览：A / B / C 三档的说明文字',
    result: '按「包 id + 内容哈希」保存；worker 不是安全边界',
    tags: ['包变了就作废', '不挡网络'],
    primary: '保存级别',
    secondary: '沿用上次',
  },
  {
    no: 17,
    id: 'person-delete',
    title: '删除一个人',
    origin: '社交 / 情绪 › 维护与删除',
    tier: 'C',
    trigger: '你点了「删除此人」',
    preview: '不需要预览：会同时扣掉他在群统计里的贡献',
    result: '不可恢复；导出只处理一个明确的人',
    tags: ['不可恢复', '先导出'],
    primary: '删除此人',
    secondary: '先导出',
  },
  {
    no: 18,
    id: 'archive-clear',
    title: '清空全部档案',
    origin: '口风 › 档案',
    tier: 'C',
    trigger: '你点了「清空全部档案」',
    preview: '不需要预览',
    result: '不可恢复；超期档案只隐藏，清理要显式执行',
    tags: ['不可恢复', '认不出的原样保留'],
    primary: '清空',
    secondary: '算了',
  },
  {
    no: 19,
    id: 'pack-scope-write',
    title: '包级范围写入',
    origin: '状态变量 / 数据集合',
    tier: 'C',
    trigger: '包要写包级范围的数据',
    preview: '不需要预览：作用域写在按钮上',
    result: '需要显式确认；写操作由壳复核写权与模块停用判据',
    tags: ['要显式确认', '逐次复核'],
    primary: '确认包级范围',
    secondary: '只写本次',
  },
]

export function deskCardSpec(id: string): DeskCardSpec {
  const spec = DESK_CARDS.find((item) => item.id === id)
  if (spec === undefined) throw new Error(`未知决策卡：${id}`)
  return spec
}

/** 一条白话词典：白话名、原词、一句话、第一次遇到它的抽屉。 */
export interface DeskTerm {
  readonly plain: string
  readonly term: string
  readonly note: string
  readonly handle: DeskHandle | 'security'
}

export const DESK_GLOSSARY: readonly DeskTerm[] = [
  { plain: '时刻', term: 'moment', note: '它现在处于哪一种状态。一共八种。', handle: 'now' },
  { plain: '亮着的卡', term: 'lit slip', note: '台面上唯一能操作的那一张。', handle: 'now' },
  { plain: '压着的卡', term: 'stacked', note: '还没轮到的卡。压暗但看得见。', handle: 'now' },
  { plain: '盖章', term: 'stamp', note: '同意。主按钮只有一个，就是它。', handle: 'now' },
  { plain: '先不', term: 'snooze', note: '这次不管它。卡会留在「等你」里。', handle: 'now' },
  { plain: '红夹子', term: 'clip', note: '夹出来的是必须你点头的事。', handle: 'now' },
  { plain: '待确认', term: 'pending', note: '已经发生、等你决定的事。', handle: 'waiting' },
  {
    plain: '一次性令牌',
    term: 'one-shot token',
    note: '预览给的凭证。刷新或确认后就作废。',
    handle: 'waiting',
  },
  { plain: '预览', term: 'preview', note: '先看会发生什么，不改任何东西。', handle: 'waiting' },
  { plain: '拒绝', term: 'deny', note: '这次不放行。同一个请求不会再来问。', handle: 'waiting' },
  { plain: '回滚', term: 'rollback', note: '撤销上一次操作，回到之前的样子。', handle: 'waiting' },
  {
    plain: '回执',
    term: 'receipt',
    note: '一次操作的凭证：成没成、什么时候、摘要。',
    handle: 'records',
  },
  { plain: '操作 id', term: 'operationId', note: '回执的编号。查回执用它。', handle: 'records' },
  {
    plain: '结果未知',
    term: 'unknown',
    note: '它发出去了但没收到答复。不会自动重发。',
    handle: 'records',
  },
  { plain: '授权台账', term: 'ledger', note: '所有给过的授权，撤销了也留底。', handle: 'records' },
  {
    plain: '迁移报告',
    term: 'grantMigration',
    note: '包升级后哪些授权保留、哪些要重问。',
    handle: 'records',
  },
  { plain: '墓碑', term: 'tombstone', note: '删掉后留的记号，防止旧数据复活。', handle: 'records' },
  { plain: '世界', term: 'world', note: '一个扩展。它给聊天加本事。', handle: 'content' },
  { plain: '包', term: 'pack', note: '世界的内容。装上它才有功能。', handle: 'content' },
  { plain: '扩展', term: 'extension', note: '挂在主包旁边一起用的包。', handle: 'content' },
  { plain: '主包', term: 'primary', note: '组合里最主要的那个包。', handle: 'content' },
  { plain: '内置包', term: 'builtin', note: '随扩展一起发的包，不能卸载。', handle: 'content' },
  {
    plain: '组合',
    term: 'composition',
    note: '主包 + 扩展 + 覆盖，写成一份设置档。',
    handle: 'content',
  },
  {
    plain: '覆盖',
    term: 'override',
    note: '对某个模块的单独处理：保留、替换或停用。',
    handle: 'content',
  },
  { plain: '模块', term: 'module', note: '包里的一个功能单元，可以单独停用。', handle: 'content' },
  {
    plain: 'Playbook',
    term: 'playbook',
    note: '工坊里编辑的草稿：条件树 + 状态机 + 界面。',
    handle: 'content',
  },
  {
    plain: '面板项',
    term: 'panelItems',
    note: '包里声明要显示在面板上的东西。',
    handle: 'content',
  },
  { plain: '工具', term: 'tool', note: '它能调用的动作。调用前要授权。', handle: 'content' },
  { plain: '派生', term: 'derivation', note: '由别的包复制出来再改的包。', handle: 'content' },
  { plain: '场景预设', term: 'preset', note: '一整套开关的打包选择。', handle: 'settings' },
  { plain: '作用域', term: 'scope', note: '数据归谁：包 / 群 / 私 / 会话 / 人。', handle: 'settings' },
  { plain: '会话', term: 'session', note: '一次聊天。授权和记忆都按它算。', handle: 'settings' },
  {
    plain: '人物向量',
    term: 'personVector',
    note: '它对一个人的印象，只显示可解释的计数。',
    handle: 'settings',
  },
  {
    plain: '关系边',
    term: 'edge',
    note: '两个人之间的可解释计数：同群、回复、@。',
    handle: 'settings',
  },
  { plain: '保留期', term: 'retentionDays', note: '数据留多少天，到期自动清。', handle: 'settings' },
  {
    plain: '注入预算',
    term: 'budgetChars',
    note: '每次聊天最多塞多少字给它看。',
    handle: 'settings',
  },
  { plain: '常驻', term: 'resident', note: '每次聊天都带上的那部分提示。', handle: 'settings' },
  {
    plain: '自定义提示词',
    term: 'customPrompt',
    note: '你额外写给它的话，最多 3000 字。',
    handle: 'settings',
  },
  { plain: '每日额度', term: 'dailyQuota', note: '一天最多主动找你几次。', handle: 'settings' },
  { plain: '静默时段', term: 'quietHours', note: '这段时间它不主动找你。', handle: 'settings' },
  { plain: '婉拒退避', term: 'backoff', note: '你拒绝后，下一次会隔更久。', handle: 'settings' },
  { plain: '审核队列', term: 'reviewQueue', note: '它想记住的东西，等你批准。', handle: 'settings' },
  { plain: '内置语感', term: 'rpBoost', note: '它说话的腔调，可选几档。', handle: 'settings' },
  { plain: '印象差', term: 'drift', note: '这个人的印象和上次差多少。', handle: 'settings' },
  {
    plain: '成本预览',
    term: 'costPreview',
    note: '每次聊天大概用掉多少 token。',
    handle: 'settings',
  },
  { plain: '启用期', term: 'enablement', note: '这一轮启用开始的时间。', handle: 'settings' },
  { plain: 'A 级', term: 'level A', note: '只管这一次聊天，到点自动失效。', handle: 'security' },
  { plain: 'B 级', term: 'level B', note: '每次调用都要你确认。', handle: 'security' },
  { plain: 'C 级', term: 'level C', note: '最严的一档，不继承、不自动放行。', handle: 'security' },
  {
    plain: '隔离级别',
    term: 'isolation',
    note: '包里的代码怎么跑：worker / 子进程 / 阻断。',
    handle: 'security',
  },
  { plain: '沙箱', term: 'sandbox', note: '包自己画的界面在隔离的框里跑。', handle: 'security' },
  { plain: '启动基线', term: 'baseline', note: '包内容的指纹记录。变了就转只读。', handle: 'security' },
  { plain: '防护探针', term: 'canary', note: '出现次数带签名，被改会报错。', handle: 'security' },
  { plain: '信任', term: 'trust', note: '你认不认这个签名。', handle: 'security' },
  {
    plain: '作者公钥',
    term: 'publicKey',
    note: '作者的签名钥匙。第一次见要你接受。',
    handle: 'security',
  },
  { plain: '签名', term: 'signature', note: '证明这个包是谁做的。', handle: 'security' },
  { plain: '只读', term: 'read-only', note: '能看不能改。基线异常或写权被拒时。', handle: 'security' },
  {
    plain: '写权',
    term: 'writable',
    note: '能不能改东西。旧世界先启用时新世界会被拒。',
    handle: 'security',
  },
]

/** 按原词查一条白话。台面上每个词第一次出现时用它取解释。 */
export function deskTermOf(term: string): DeskTerm | undefined {
  return DESK_GLOSSARY.find((item) => item.term === term)
}

/** 八条台面规则。少任何一条，台面就退回「一堆带名字的按钮」。 */
export const DESK_RULES: readonly string[] = [
  '台面上只有一张亮着的卡。其余压暗到能看清，但不抢眼，也不藏起来。',
  '每张卡只有一个主按钮。次要动作永远叫「先不」。',
  '白话先行。每个词第一次出现时带一句话解释，原词写在下面。',
  '红色只给「等你」。别处不用红。',
  '做过的都留底。能撤销的写「可以撤销」，不能的写清为什么。',
  '危险的事分两步：先预览，再盖章。预览给一次性令牌，刷新就作废。C 档再确认一次。',
  '永远有「我现在不想管」。卡留在「等你」里，不弹窗、不催、不倒计时。',
  '一次只问一件事。三件事就是三张卡，不一次问三个。',
]

/** 台面下发给浏览器的一份文案。浏览器只渲染，不另抄一份。 */
export interface DeskCopy {
  readonly handles: readonly DeskHandleSpec[]
  readonly moments: readonly DeskMomentSpec[]
  readonly tiers: readonly DeskCardTierSpec[]
  readonly cards: readonly DeskCardSpec[]
  readonly glossary: readonly DeskTerm[]
  readonly rules: readonly string[]
}

export function deskCopy(): DeskCopy {
  return {
    handles: DESK_HANDLE_SPECS,
    moments: DESK_MOMENT_SPECS,
    tiers: DESK_CARD_TIER_SPECS,
    cards: DESK_CARDS,
    glossary: DESK_GLOSSARY,
    rules: DESK_RULES,
  }
}