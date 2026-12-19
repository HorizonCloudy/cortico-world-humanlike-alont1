/**
 * 群聊接话提醒（group）：只在群聊的当轮附注里加一句「接话还是旁听」。
 *
 * 从旧 src/group-chat.ts 的 groupHint 移植的语义（不 import 根 src）：
 * - 只在群聊里出现，私聊一律不触发；
 * - 只是当轮附注，随来信投递（piggyback），不单独唤醒模型；
 * - 只给建议，不拦发送：模块零工具，没有发送入口，也没有任何写操作；
 * - 只在有把握时出现：点到本人、公开求助、明显在回别人或只是短附和；
 *   普通闲聊不插话。
 *
 * 身份只在一处：包/模块归属登记在 src/modules/registrations.ts；本文件只有
 * 附注提供者自己的 id（与共享附注表同名）。当前场合只看最后一封来信的
 * 发送者键（shared.channelOfSenderKey），不自己拼前缀，也不拿整批累积的
 * senderKeys 判定混合批次。「点到你」优先用信封事实（atMe / mentioned），
 * 字面规则只是没有元数据的平台上的兜底。
 *
 * 本重制版只拿得到当轮事实（本批来信的发言人集合、最后一封的本人正文、
 * 发送者键与信封标记），不像旧世界那样回看群历史。因此判定收窄成文本与
 * 批内发言人的保守启发式：拿不准时返回 undefined，宁可不说。
 */
import type { RegisteredTurnNoteProvider, TurnNoteContext } from '../registry.ts';
import { channelOfSenderKey, type ChannelKind } from './shared.ts';

/** 附注提供者 id：与共享附注表 BUILTIN_TURN_NOTE_PROVIDERS 里的键同名。 */
export const GROUP_HINT_ID = 'builtin.group_hint';

/** 一句建议只分三种：点到自己、公开求助、先旁听。 */
export type GroupAdvice = 'addressed' | 'open' | 'listen';

/** 判定用的当轮事实：全部来自最后一封来信与本批发言人，不回看历史。 */
export interface GroupHintFacts {
  /** 最后一封来信的谈话种类：混合批次按最后一封判，不用整批 senderKeys。 */
  readonly channel: ChannelKind;
  readonly latestText: string;
  /** 本批来信里不同发言人的数量；多于一个说明不止一个人在说。 */
  readonly speakers: number;
  /** 最后一封来信是否明确点到本人（信封 atMe / mentioned）。 */
  readonly atMe: boolean;
  /** 本批是否有直接请求事实（direct_request：@ 或问句标记）。 */
  readonly directRequest: boolean;
}

/**
 * 明确点到本人：@你、@某人(你)、或「你在/你帮/你觉得」这类直接对你说的句子。
 * 故意不收裸的「你好」：群里的问候不一定是对她说的。
 * 有 atMe / mentioned 元数据时不依赖这条（真实 @<角色名> 不一定含字面「你」）。
 */
const ADDRESSED =
  /(?:^|[\s，,。！!？?：:])@你(?=$|[\s，,。！!？?：:])|\(你\)|（你）|(?:^|[，,。！!？?\s])(?:你|您)(?:在|来|说|觉得|看|帮|能|会|要|怎么|为什么|是不是|有没有|可不可以)|(?:问|找|叫|请)(?:一下)?你(?:[，,。！!？?\s]|$)/u;

/** 在群里对所有人问：有公开的称呼，同时带疑问标记。 */
const PUBLIC_AUDIENCE = /(?:大家|大伙|各位|你们|群里|有没有人|有人|谁能|谁会|哪位)/u;
const QUESTION =
  /[?？]|(?:吗|嘛|么|呢)[\s。！!～~]*$|(?:怎么|如何|为什么|多少|哪里|哪儿|啥|什么|谁|几点|会不会|能不能|可不可以|有没有)/u;

/** 在回别人：开头 @ 的不是本人，或带平台回复标记。 */
const REPLY_OTHER = /^(?:@(?!你)[^\s@]{1,32}|\[回复#[^\]]+\]|回复(?!你)[^\s：:]{1,16})/u;

/** 短附和/语气词：接话价值低，先旁听。 */
const BACKCHANNEL =
  /^(?:嗯+|哦+|噢+|好+|行|对|是的?|确实|哈哈+|hhh+|收到|了解|懂了|笑死|草|6+|牛|可以)[\s。！!～~…]*$/iu;

/**
 * 一句建议的类型；拿不准时不返回。
 * 顺序固定：
 * 1. 点到本人（信封事实优先，字面规则兜底）最优先；
 * 2. 明确在回别人 → 旁听；即使正文里带着「大家谁知道」，那也是在接别人的话，
 *    不能因为公开问句的标记就反过来劝她插话；
 * 3. 公开求助 → 可以接；
 * 4. 其余只在有旁听证据时给（多人批次、短附和）。
 */
export function groupAdviceOf(facts: GroupHintFacts): GroupAdvice | undefined {
  if (facts.channel !== 'group') return undefined;
  const text = facts.latestText.replace(/\s+/g, ' ').trim();
  if (text === '') return undefined;
  if (facts.atMe || ADDRESSED.test(text)) return 'addressed';
  if (REPLY_OTHER.test(text)) return 'listen';
  if (PUBLIC_AUDIENCE.test(text) && (facts.directRequest || QUESTION.test(text))) return 'open';
  if (facts.speakers > 1 || BACKCHANNEL.test(text)) return 'listen';
  return undefined;
}

/** 给人看的短句；只描述当轮，不替她做决定，也不阻断发送。 */
export function groupHintTextOf(advice: GroupAdvice): string {
  switch (advice) {
    case 'addressed':
      return '〔群聊〕这条在点你：接住它，就事论事回一句。';
    case 'open':
      return '〔群聊〕这是在群里公开问的：知道就接一句，不知道别硬答。';
    case 'listen':
      return '〔群聊〕这像是他们在彼此接话：没点你就先旁听，这轮可以不发。';
  }
}

/**
 * 模块级附注提供者：零工具模块的当轮提示。
 * 只读本会话事实；不写状态、不推事件、不登记主动联系。
 */
export const GROUP_HINT: RegisteredTurnNoteProvider = {
  id: GROUP_HINT_ID,
  description:
    '群聊接话提示：只在群聊里按当轮来信给一句接话或旁听的建议；不单独唤醒、不拦发送、不写任何状态。',
  permissions: ['session.read.group'],
  provide(ctx: TurnNoteContext) {
    const advice = groupAdviceOf({
      channel: channelOfSenderKey(ctx.latestSenderKey),
      latestText: ctx.latestText,
      speakers: ctx.speakerIds.size,
      atMe: ctx.atMe || ctx.mentioned,
      directRequest: ctx.directRequest,
    });
    // 没有明确建议时整段收掉：只在相关时出现，不占当轮上下文。
    return advice === undefined ? { suppressStatic: true } : groupHintTextOf(advice);
  },
};
