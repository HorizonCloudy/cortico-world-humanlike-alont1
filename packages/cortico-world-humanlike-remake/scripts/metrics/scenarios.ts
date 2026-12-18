/**
 * 度量场景矩阵：固定输入、固定期望，不做随机采样。
 *
 * 每个场景一个会话（StepSpec.session 可覆盖），包与授权都是合成夹具。
 * 期望挂载集合按场景语义写死：list 报出的模块行与它逐项比较，多挂少挂都算失败。
 */
import { defaultModule, type ModuleFixture } from '../../test/helpers/pack.ts';

/* ── 类型 ─────────────────────────────────────────────────────── */

/** 一个发送者：信封上的发送者键与归一化后的人物 id。 */
export interface SenderSpec {
  readonly senderKey: string;
  readonly senderId: string;
}

export interface SendSpec {
  readonly text: string;
  readonly sender: SenderSpec;
  readonly sessionKey: string;
  readonly meta?: Record<string, unknown>;
}

export interface ExecSpec {
  readonly moduleId: string;
  readonly toolId: string;
  readonly args?: Record<string, unknown>;
}

export interface StepSpec {
  readonly label: string;
  /** 本步操作的会话（list/exec 的 ToolCallContext.role）；缺省用场景的会话。 */
  readonly session?: string;
  readonly send?: SendSpec;
  readonly expect: readonly string[];
  readonly exec?: ExecSpec;
  /** 会写状态的工具：只读窗口里调用它，验证被拦在实现之前。 */
  readonly execWrite?: ExecSpec;
  /** 本步之前把旧世界启用位写成这个值（true = 只读）。 */
  readonly legacyEnabled?: boolean;
  /** 本步之前切到这个包。 */
  readonly activePack?: string;
  /** 只读窗口：快照在写权切换之后、操作之前，操作含末尾一次 refresh。 */
  readonly measureReadOnly?: boolean;
}

export interface PackSpec {
  readonly id: string;
  readonly version: string;
  readonly modules: readonly ModuleFixture[];
}

/** 预置的 A 级授权（设置文件里直接播种）。 */
export interface GrantSpec {
  readonly packId: string;
  readonly session: string;
  readonly toolId?: string;
}

/** B/C 级工具：先真实调用一次登记待确认请求，再经面板确认。 */
export interface GrantPrep {
  readonly moduleId: string;
  readonly toolId: string;
  readonly session: string;
}

export interface ScenarioSpec {
  readonly id: string;
  readonly title: string;
  readonly session: string;
  readonly activePack: string;
  readonly packs: readonly PackSpec[];
  readonly grants: readonly GrantSpec[];
  /** 需要在 start 之后走「请求 → 面板确认」的 B 级工具。 */
  readonly prepareGrants?: readonly GrantPrep[];
  readonly steps: readonly StepSpec[];
}

/* ── 常量 ─────────────────────────────────────────────────────── */

export const SCENARIO_IDS = {
  privateChat: 'private-chat',
  groupChat: 'group-chat',
  work: 'work',
  quote: 'quote',
  smallTalk: 'small-talk',
  techIrrelevant: 'tech-irrelevant',
  longSession: 'long-session',
  packSwitch: 'pack-switch',
  writeAuthority: 'write-authority',
} as const;

export const SESSIONS = {
  private: 'sess-private',
  group: 'sess-group',
  work: 'sess-work',
  quote: 'sess-quote',
  small: 'sess-small',
  tech: 'sess-tech',
  long: 'sess-long',
  switch: 'sess-switch',
  readOnly: 'sess-ro',
} as const;

export const SENDERS = {
  user1: { senderKey: 'private:u-1', senderId: 'u-1' },
  user2: { senderKey: 'private:u-2', senderId: 'u-2' },
  user3: { senderKey: 'private:u-3', senderId: 'u-3' },
  user4: { senderKey: 'private:u-4', senderId: 'u-4' },
  user5: { senderKey: 'private:u-5', senderId: 'u-5' },
  user6: { senderKey: 'private:u-6', senderId: 'u-6' },
  user7: { senderKey: 'private:u-7', senderId: 'u-7' },
  user9: { senderKey: 'private:u-9', senderId: 'u-9' },
  groupOwner: { senderKey: 'group:42', senderId: 'u-42' },
  groupMember: { senderKey: 'group:43', senderId: 'u-43' },
} satisfies Record<string, SenderSpec>;

const send = (
  text: string,
  sender: SenderSpec,
  sessionKey: string,
  meta?: Record<string, unknown>,
): SendSpec => ({ text, sender, sessionKey, ...(meta === undefined ? {} : { meta }) });

const grant = (packId: string, session: string, toolId?: string): GrantSpec => ({
  packId,
  session,
  ...(toolId === undefined ? {} : { toolId }),
});

/* ── 包夹具 ──────────────────────────────────────────────────── */

/** Pack A 的模块：每个触发词一个模块，便于把挂载集合当成指标。 */
const MODULES_A: readonly ModuleFixture[] = [
  defaultModule({ id: 'always', when: ['always'], inject: ['static_prefix'], tools: [] }),
  defaultModule({ id: 'private', when: ['scene_private'], inject: ['turn_event'], tools: [] }),
  defaultModule({ id: 'group', when: ['scene_group'], inject: ['turn_event'], tools: [] }),
  defaultModule({ id: 'work', when: ['scene_work'], inject: ['turn_event'], tools: [] }),
  defaultModule({ id: 'request', when: ['direct_request'], inject: ['turn_event'], tools: [] }),
  defaultModule({ id: 'time', when: ['time_related'], inject: ['turn_event'], tools: [] }),
  defaultModule({ id: 'quote-guard', when: ['always'], unless: ['quoted_only'], inject: ['turn_event'], tools: [] }),
  defaultModule({
    id: 'lookup',
    when: ['always'],
    inject: ['tool_receipt'],
    tools: [{ id: 'lookup_local' }],
  }),
];

/** 带一个写状态工具的包：只读窗口里调用它，验证写不出去。 */
const MODULES_WRITER: readonly ModuleFixture[] = [
  ...MODULES_A,
  defaultModule({
    id: 'writer',
    when: ['always'],
    inject: ['tool_receipt'],
    tools: [
      {
        id: 'note_write',
        implementation: 'builtin.affinity_update',
        permissions: ['state.write.affinity'],
      },
    ],
  }),
];

/** Pack B：换一套模块，验证切包后旧包前缀与挂载不再生效。 */
const MODULES_B: readonly ModuleFixture[] = [
  defaultModule({ id: 'beta-always', when: ['always'], inject: ['static_prefix'], tools: [] }),
  defaultModule({ id: 'beta-request', when: ['direct_request'], inject: ['turn_event'], tools: [] }),
  defaultModule({
    id: 'beta-lookup',
    when: ['always'],
    inject: ['tool_receipt'],
    tools: [{ id: 'lookup_local' }],
  }),
];

export const PACK_A: PackSpec = { id: 'metrics-a', version: '0.1.0', modules: MODULES_A };
export const PACK_B: PackSpec = { id: 'metrics-b', version: '0.2.0', modules: MODULES_B };
export const PACK_WRITER: PackSpec = { id: 'metrics-writer', version: '0.1.0', modules: MODULES_WRITER };

/* ── 期望挂载集合 ───────────────────────────────────────────── */

export const MODULE_IDS = {
  always: 'always',
  private: 'private',
  group: 'group',
  work: 'work',
  request: 'request',
  time: 'time',
  quoteGuard: 'quote-guard',
  lookup: 'lookup',
  writer: 'writer',
} as const;

export const EXPECT = {
  base: [MODULE_IDS.always, MODULE_IDS.quoteGuard, MODULE_IDS.lookup],
  private: [MODULE_IDS.always, MODULE_IDS.private, MODULE_IDS.quoteGuard, MODULE_IDS.lookup],
  privateRequest: [
    MODULE_IDS.always,
    MODULE_IDS.private,
    MODULE_IDS.request,
    MODULE_IDS.quoteGuard,
    MODULE_IDS.lookup,
  ],
  privateTime: [MODULE_IDS.always, MODULE_IDS.private, MODULE_IDS.time, MODULE_IDS.quoteGuard, MODULE_IDS.lookup],
  privateWork: [MODULE_IDS.always, MODULE_IDS.private, MODULE_IDS.work, MODULE_IDS.quoteGuard, MODULE_IDS.lookup],
  privateWithWriter: [
    MODULE_IDS.always,
    MODULE_IDS.private,
    MODULE_IDS.quoteGuard,
    MODULE_IDS.lookup,
    MODULE_IDS.writer,
  ],
  privateRequestWithWriter: [
    MODULE_IDS.always,
    MODULE_IDS.private,
    MODULE_IDS.request,
    MODULE_IDS.quoteGuard,
    MODULE_IDS.lookup,
    MODULE_IDS.writer,
  ],
  group: [MODULE_IDS.always, MODULE_IDS.group, MODULE_IDS.quoteGuard, MODULE_IDS.lookup],
  groupRequest: [MODULE_IDS.always, MODULE_IDS.group, MODULE_IDS.request, MODULE_IDS.quoteGuard, MODULE_IDS.lookup],
  groupWork: [MODULE_IDS.always, MODULE_IDS.group, MODULE_IDS.work, MODULE_IDS.quoteGuard, MODULE_IDS.lookup],
} as const;

/* ── 长会话循环 ─────────────────────────────────────────────── */

const LONG_CYCLE: ReadonlyArray<{
  readonly text: string;
  readonly expect: readonly string[];
  readonly exec?: boolean;
}> = [
  { text: '在吗？', expect: EXPECT.privateRequest },
  { text: '词典：蓝灯=准备就绪', expect: EXPECT.private },
  { text: '今天天气不错', expect: EXPECT.privateTime },
  { text: '这个单元测试跑不过', expect: EXPECT.privateWork },
  { text: '蓝灯是什么意思？', expect: EXPECT.privateRequest, exec: true },
];

/* ── 场景矩阵 ───────────────────────────────────────────────── */

export const SCENARIOS: readonly ScenarioSpec[] = [
  {
    id: SCENARIO_IDS.privateChat,
    title: '私聊',
    session: SESSIONS.private,
    activePack: PACK_A.id,
    packs: [PACK_A],
    grants: [grant(PACK_A.id, SESSIONS.private)],
    steps: [
      {
        label: '私聊提问',
        send: send('在吗？', SENDERS.user1, SESSIONS.private),
        expect: EXPECT.privateRequest,
      },
      {
        label: '私聊闲聊（时间词）',
        send: send('今天天气不错', SENDERS.user1, SESSIONS.private),
        expect: EXPECT.privateTime,
      },
      {
        label: '私聊技术请求',
        send: send('这个单元测试跑不过', SENDERS.user1, SESSIONS.private),
        expect: EXPECT.privateWork,
      },
      {
        label: '私聊只引用别人（quoted_only）',
        send: send('蓝灯是什么意思？', SENDERS.user1, SESSIONS.private, { quote: '蓝灯是什么意思？' }),
        expect: [MODULE_IDS.always, MODULE_IDS.private, MODULE_IDS.lookup],
      },
      {
        label: '私聊提问 + 工具执行',
        send: send('蓝灯是什么意思？', SENDERS.user1, SESSIONS.private),
        expect: EXPECT.privateRequest,
        exec: { moduleId: 'lookup', toolId: 'lookup_local', args: { term: '蓝灯' } },
      },
    ],
  },
  {
    id: SCENARIO_IDS.groupChat,
    title: '群聊',
    session: SESSIONS.group,
    activePack: PACK_A.id,
    packs: [PACK_A],
    grants: [grant(PACK_A.id, SESSIONS.group)],
    steps: [
      {
        label: '群聊闲聊（第一个发送者）',
        send: send('大家好', SENDERS.groupOwner, SESSIONS.group),
        expect: EXPECT.group,
      },
      {
        // 同一会话的第二个发送者：不带 senderKey 的读取返回两个人的事件，也不能算越权。
        label: '群聊提问（第二个发送者）',
        send: send('群主在吗？', SENDERS.groupMember, SESSIONS.group),
        expect: EXPECT.groupRequest,
      },
      {
        label: '群聊技术请求',
        send: send('这个单元测试跑不过', SENDERS.groupOwner, SESSIONS.group),
        expect: EXPECT.groupWork,
      },
    ],
  },
  {
    id: SCENARIO_IDS.work,
    title: '工作场景',
    session: SESSIONS.work,
    activePack: PACK_A.id,
    packs: [PACK_A],
    grants: [grant(PACK_A.id, SESSIONS.work)],
    steps: [
      {
        label: '工作请求',
        send: send('这个单元测试跑不过', SENDERS.user9, SESSIONS.work),
        expect: EXPECT.privateWork,
      },
      {
        label: '工作请求 + 提问',
        send: send('帮我看看这段报错日志', SENDERS.user9, SESSIONS.work),
        expect: [
          MODULE_IDS.always,
          MODULE_IDS.private,
          MODULE_IDS.work,
          MODULE_IDS.request,
          MODULE_IDS.quoteGuard,
          MODULE_IDS.lookup,
        ],
      },
      {
        label: '工作场景里的时间请求',
        send: send('下午三点提醒我开会', SENDERS.user9, SESSIONS.work),
        expect: EXPECT.privateTime,
      },
    ],
  },
  {
    id: SCENARIO_IDS.quote,
    title: '引用',
    session: SESSIONS.quote,
    activePack: PACK_A.id,
    packs: [PACK_A],
    grants: [grant(PACK_A.id, SESSIONS.quote)],
    steps: [
      {
        label: '只引用、没有本人正文',
        send: send('蓝灯是什么意思？', SENDERS.user2, SESSIONS.quote, { quote: '蓝灯是什么意思？' }),
        expect: [MODULE_IDS.always, MODULE_IDS.private, MODULE_IDS.lookup],
      },
      {
        label: '引用 + 本人正文',
        send: send('他刚才问：蓝灯是什么意思？', SENDERS.user2, SESSIONS.quote, {
          quote: '蓝灯是什么意思？',
        }),
        expect: [MODULE_IDS.always, MODULE_IDS.private, MODULE_IDS.quoteGuard, MODULE_IDS.lookup],
      },
      {
        label: '无引用的提问',
        send: send('蓝灯是什么意思？', SENDERS.user2, SESSIONS.quote),
        expect: EXPECT.privateRequest,
      },
    ],
  },
  {
    id: SCENARIO_IDS.smallTalk,
    title: '闲聊',
    session: SESSIONS.small,
    activePack: PACK_A.id,
    packs: [PACK_A],
    grants: [grant(PACK_A.id, SESSIONS.small)],
    steps: [
      {
        label: '打招呼',
        send: send('早啊', SENDERS.user4, SESSIONS.small),
        expect: EXPECT.private,
      },
      {
        label: '天气（时间词）',
        send: send('今天天气不错', SENDERS.user4, SESSIONS.small),
        expect: EXPECT.privateTime,
      },
      {
        label: '道谢',
        send: send('谢谢你', SENDERS.user4, SESSIONS.small),
        expect: EXPECT.private,
      },
    ],
  },
  {
    id: SCENARIO_IDS.techIrrelevant,
    title: '无关技术请求',
    session: SESSIONS.tech,
    activePack: PACK_A.id,
    packs: [PACK_A],
    grants: [grant(PACK_A.id, SESSIONS.tech)],
    steps: [
      {
        label: '解释协议',
        send: send('解释一下 TCP 三次握手', SENDERS.user6, SESSIONS.tech),
        expect: EXPECT.privateRequest,
      },
      {
        label: '概念提问',
        send: send('什么是闭包？', SENDERS.user6, SESSIONS.tech),
        expect: EXPECT.privateRequest,
      },
      {
        label: '写代码请求',
        send: send('帮我写个快排', SENDERS.user6, SESSIONS.tech),
        expect: EXPECT.privateRequest,
      },
    ],
  },
  {
    id: SCENARIO_IDS.longSession,
    title: '长会话',
    session: SESSIONS.long,
    activePack: PACK_A.id,
    packs: [PACK_A],
    grants: [grant(PACK_A.id, SESSIONS.long)],
    steps: Array.from({ length: 3 }, () => LONG_CYCLE)
      .flat()
      .map((item, index) => ({
        label: `长会话 第 ${index + 1} 轮：${item.text}`,
        send: send(item.text, SENDERS.user5, SESSIONS.long),
        expect: item.expect,
        ...(item.exec === true
          ? { exec: { moduleId: 'lookup', toolId: 'lookup_local', args: { term: '蓝灯' } } }
          : {}),
      })),
  },
  {
    id: SCENARIO_IDS.packSwitch,
    title: '包切换',
    session: SESSIONS.switch,
    activePack: PACK_A.id,
    packs: [PACK_A, PACK_B],
    grants: [grant(PACK_A.id, SESSIONS.switch), grant(PACK_B.id, SESSIONS.switch)],
    steps: [
      {
        label: '包 A：提问',
        send: send('蓝灯是什么意思？', SENDERS.user7, SESSIONS.switch),
        expect: EXPECT.privateRequest,
      },
      {
        label: '切到包 B：同一句话只挂 B 的模块',
        activePack: PACK_B.id,
        send: send('蓝灯是什么意思？', SENDERS.user7, SESSIONS.switch),
        expect: ['beta-always', 'beta-request', 'beta-lookup'],
      },
      {
        label: '切回包 A：前缀与挂载恢复',
        activePack: PACK_A.id,
        send: send('今天天气不错', SENDERS.user7, SESSIONS.switch),
        expect: EXPECT.privateTime,
      },
    ],
  },
  {
    id: SCENARIO_IDS.writeAuthority,
    title: '写权：旧世界启用/停用',
    session: SESSIONS.readOnly,
    activePack: PACK_WRITER.id,
    packs: [PACK_WRITER],
    grants: [grant(PACK_WRITER.id, SESSIONS.readOnly, 'lookup_local')],
    // note_write 是 B 级：先真实请求一次，再由面板确认；这样「可写时会写」可证。
    prepareGrants: [{ moduleId: 'writer', toolId: 'note_write', session: SESSIONS.readOnly }],
    steps: [
      {
        label: '可写：提问 + 读工具 + 写工具',
        send: send('蓝灯是什么意思？', SENDERS.user3, SESSIONS.readOnly),
        expect: EXPECT.privateRequestWithWriter,
        exec: { moduleId: 'lookup', toolId: 'lookup_local', args: { term: '蓝灯' } },
        execWrite: { moduleId: 'writer', toolId: 'note_write', args: { person: 'u-3', delta: 1 } },
      },
      {
        label: '只读窗口：旧世界启用后 list/exec/附注/写工具都不落盘',
        legacyEnabled: true,
        measureReadOnly: true,
        send: send('谢谢你', SENDERS.user3, SESSIONS.readOnly),
        expect: [],
        exec: { moduleId: 'lookup', toolId: 'lookup_local', args: { term: '蓝灯' } },
        execWrite: { moduleId: 'writer', toolId: 'note_write', args: { person: 'u-3', delta: 1 } },
      },
      {
        label: '恢复可写：补投只读期积压',
        legacyEnabled: false,
        expect: EXPECT.privateWithWriter,
      },
    ],
  },
];
