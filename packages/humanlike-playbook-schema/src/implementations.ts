/**
 * 预审实现目录：实现 id → 它真正需要的权限。纯数据，不含任何可执行内容。
 *
 * 壳与工坊都从这张表取，不各抄一份；包内文件绝不被 import/eval/vm，
 * 这张表只供静态校验器判断未知实现与缺权限。
 */
import type { ImplementationInfo } from './types.ts'

/**
 * 内置实现表。新增实现时只改这里。
 * 权限名是宿主能力面里的稳定标识，改动属于契约变更。
 */
export const BUILTIN_IMPLEMENTATIONS: ReadonlyMap<string, ImplementationInfo> = new Map([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
  // 主动联系：只登记意图，不发送；真正发送由壳的调度器统一判定（B 级）。
  ['builtin.proactive_intent', { permissions: ['proactive.contact'] }],
  // 默认包 humanlike-default 的五个模块：读当前会话内的资料是 A 级，写自身状态是 B 级。
  // 壳与工坊都从这张表核定级别，同一个包在两边得到同一个结果。
  ['builtin.affinity_lookup', { permissions: ['session.read.affinity'] }],
  ['builtin.affinity_update', { permissions: ['state.write.affinity'] }],
  ['builtin.life_now', { permissions: ['session.read.life'] }],
  ['builtin.life_update', { permissions: ['state.write.life'] }],
  ['builtin.together_recall', { permissions: ['session.read.together'] }],
  ['builtin.together_note', { permissions: ['state.write.together'] }],
  ['builtin.mind_list', { permissions: ['session.read.mind'] }],
  ['builtin.mind_register', { permissions: ['state.write.mind'] }],
  ['builtin.mind_resolve', { permissions: ['state.write.mind'] }],
  ['builtin.pulse_now', { permissions: ['session.read.pulse'] }],
  ['builtin.pulse_update', { permissions: ['state.write.pulse'] }],
  // 默认包 humanlike-default 的其余五个模块（#13）。
  // 读自己的状态走 session.read（A，与上面五个同口径）；写状态 B；
  // 采集/唤醒/联网都是单独的能力，默认没有授权；feeling_wake 与 proactive_intent
  // 共用 proactive.contact（同一个权限面，不因为两个工具而拆成两条）。
  ['builtin.voice_summary', { permissions: ['session.read.voice'] }],
  ['builtin.voice_collect', { permissions: ['state.write.voice'] }],
  ['builtin.feeling_now', { permissions: ['session.read.feeling'] }],
  ['builtin.feeling_feel', { permissions: ['state.write.feeling'] }],
  ['builtin.feeling_wake', { permissions: ['proactive.contact'] }],
  ['builtin.clock_now', { permissions: ['session.read.clock'] }],
  ['builtin.learn_recall', { permissions: ['session.read.learn'] }],
  ['builtin.learn_note', { permissions: ['state.write.learn'] }],
  ['builtin.learn_forget', { permissions: ['state.write.learn'] }],
  ['builtin.learn_query', { permissions: ['network.search'] }],
  // 本机观察是 C 级：每次调用都要单独确认，默认没有常驻授权。
  ['builtin.real_desk', { permissions: ['local.window'] }],
  ['builtin.real_env', { permissions: ['local.env'] }],
  // 默认包 humanlike-default 的 memory 模块（#16，随 #117 并包）：读自己的记忆是 A 级，写记忆是 B 级，
  // 删除（含按人删除）是 C 级，每次都要单独确认。
  ['builtin.memory_remember', { permissions: ['state.write.memory'] }],
  ['builtin.memory_recall', { permissions: ['session.read.memory'] }],
  ['builtin.memory_inspect', { permissions: ['session.read.memory'] }],
  ['builtin.memory_stats', { permissions: ['session.read.memory'] }],
  ['builtin.memory_forget', { permissions: ['data.delete.memory'] }],
  // 默认包 humanlike-default 的 social 模块（#18，随 #117 并包）：观察/写画像与审核是 B 级，读印象是 A 级，
  // 删除（含按人删除）是 C 级。默认零模型、零联网。
  ['builtin.social_observe', { permissions: ['state.write.social'] }],
  ['builtin.social_profile', { permissions: ['session.read.social'] }],
  ['builtin.social_recall', { permissions: ['session.read.social'] }],
  ['builtin.social_review', { permissions: ['session.read.social'] }],
  ['builtin.social_approve', { permissions: ['state.write.social'] }],
  ['builtin.social_reject', { permissions: ['state.write.social'] }],
  ['builtin.social_forget', { permissions: ['data.delete.social'] }],
  ['builtin.social_export', { permissions: ['session.read.social'] }],
  ['builtin.social_stats', { permissions: ['session.read.social'] }],
  // 默认包 humanlike-default 的 emotion 模块（#19，随 #117 并包）：读自己的情绪是 A 级，拨动/写情绪记忆是 B 级，
  // 按人删除是 C 级。默认零模型、零联网。
  ['builtin.emotion_now', { permissions: ['session.read.emotion'] }],
  ['builtin.emotion_feel', { permissions: ['state.write.emotion'] }],
  ['builtin.emotion_recall', { permissions: ['session.read.emotion'] }],
  ['builtin.emotion_forget', { permissions: ['data.delete.emotion'] }],
  // 默认包 humanlike-default 的 corpus 模块（#20，随 #117 并包）：读本地语料是 A 级；写语料（四种导入）是 B 级；
  // 本地文件与删除是 C 级；网址导入另加联网（B 级）且默认关闭。
  // 四种导入都写状态，所以都声明 state.write.corpus（module.yaml 同一口径）。
  // corpus_export 虽然只读，但导出含原文，且只导出调用者自己导入的部分（不做跨人转手）。
  ['builtin.corpus_import_local', { permissions: ['local.file', 'state.write.corpus'] }],
  ['builtin.corpus_import_url', { permissions: ['network.fetch', 'state.write.corpus'] }],
  ['builtin.corpus_import_paste', { permissions: ['state.write.corpus'] }],
  ['builtin.corpus_import_ffa', { permissions: ['local.file', 'state.write.corpus'] }],
  ['builtin.corpus_recall', { permissions: ['session.read.corpus'] }],
  ['builtin.corpus_stats', { permissions: ['session.read.corpus'] }],
  ['builtin.corpus_terms', { permissions: ['session.read.corpus'] }],
  ['builtin.corpus_export', { permissions: ['session.read.corpus'] }],
  ['builtin.corpus_forget', { permissions: ['data.delete.corpus'] }],
]);

/**
 * 包自带实现的保留 id：实现就是本模块 code 入口的 run 导出，不查预审表。
 * 一个模块只有一份 code，所以只用一个 id；哪个工具被调用看 context.tool。
 * 预审表里没有它，requiredLevelOf 因此判 C：每次调用都要用户确认。
 */
export const PACK_IMPLEMENTATION = 'pack.run'

/**
 * 附注提供者：不是工具，不能绑定进 module.tools。
 *
 * 它们没有 run，只在 turn_event 通道里给纯提示词模块补动态正文；权限只用于核定
 * 它读取的能力面。与 BUILTIN_IMPLEMENTATIONS 分开登记：工坊的工具校验只看工具表，
 * 因此绑不上这里（否则会得到一个永远失败的工具）。
 */
export const BUILTIN_TURN_NOTE_PROVIDERS: ReadonlyMap<string, ImplementationInfo> = new Map([
  // 默认包 humanlike-default 的 humanizer 模块（#21，随 #117 并包）：16 类 AI 腔的当轮附注提供者，只读本会话档案。
  ['builtin.humanizer_calibrate', { permissions: ['session.read.humanizer'] }],
  // 默认包 humanlike-default 的 group 模块：群聊接话提示，只读当轮会话事实。
  ['builtin.group_hint', { permissions: ['session.read.group'] }],
]);
