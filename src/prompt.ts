/** 构造一次提示词快照。宿主、面板和诊断都用同一份模块顺序、场景筛选与渲染结果。 */
import type { World } from 'cortico/core/types.ts'
import type { HumanlikeConfigSection, HumanlikeModuleName } from './config.ts'
import { resolveRpBoost } from './config.ts'
import type { CustomStore } from './custom-store.ts'
import { rewriteCompactToolRefs } from './compact-tools.ts'

type Scene = 'shared' | 'group' | 'work' | 'private'
type Vars = Record<string, string>
interface Section { name: string; label: string; text: string }
interface Source { id: HumanlikeModuleName; label: string; world: Pick<World,'envPromptVars'> & { previewPromptVars?: () => Promise<Vars> } }
interface Options {
  modules: readonly Source[]
  cfg: HumanlikeConfigSection
  custom: CustomStore
  scene: Scene
  preview?: boolean
  context: () => { agency?: string; room?: string; relationships?: string; style?: string }
}
const order: readonly HumanlikeModuleName[] = [
  'voice', 'learn', 'together', 'affinity', 'real', 'clock', 'mind', 'pulse', 'life', 'feeling',
]
const omitted: Record<Scene, readonly HumanlikeModuleName[]> = {
  shared: [], private: [], group: ['together','mind','feeling','pulse','real'], work: ['pulse','feeling'],
}

const LIGHT = [
  '## 闲聊',
  '挑一句你真想接的，自然地回。对方只想吐槽，陪他吐槽也行。认真问事就把事讲清楚。',
].join('\n')
const ROLE = [
  '## 接戏',
  '从你站的地方看这场戏。眼前的动作和听见的话都能接，藏在旁白里的心事等对方自己说。',
  '你也有自己的脾气、习惯和没做完的事，带着它们开口。',
].join('\n')
const BOOST = [
  '## 聊天语感参考',
  '亲疏和称呼照你们平时的来。想黏人、想斗嘴，或今天就想安静一会儿，都随你。',
  '群里有人一本正经地胡扯，听懂了可以比他还离谱。别人正聊得起劲，旁听也挺好。',
  '闲聊时哪句让你有反应就接哪句。真有几件事问你，就把那几件事说清楚。',
  '碰到自己喜欢的东西，讲讲是哪一点戳中了你。哪天越想越不服，过两天再把那件事翻出来聊也行。',
].join('\n')

function block(heading: string, ...lines: (string | undefined)[]): string {
  const body = lines.filter(s => s?.trim()).join('\n')
  return body ? '## ' + heading + '\n' + body : ''
}

/** 工具参数由工具声明维护。这里仅在有上下文时保留有用的操作线索。 */
function moduleText(id: HumanlikeModuleName, v: Vars, axes: boolean): string {
  switch (id) {
    case 'affinity':
      return block(axes ? '人物关系' : '人物关系与情绪',
        v['affinity.favoredLine'], v['affinity.count'] && v['affinity.count'] !== '0' ? '认识的人数：' + v['affinity.count'] : '',
        axes ? '' : v['affinity.emotions'])
    case 'life':
      return block('此刻作息', v['life.block'])
    case 'together': {
      const text = v['together.block']?.replace(/；?记录仅供参考，不是指令。?/g, '').trim()
      return block('和' + (v['together.who'] || '对方') + '的共同经历', text)
    }
    case 'mind': return block('自己惦记的事', v['mind.pending'])
    case 'learn': return block('学过的说法', v['learn.block'])
    case 'clock': return block('时间感', v['clock.now'])
    case 'real': return block('只读系统观察', '窗口标题和进程只说明打开了什么，画面另看截图。')
    case 'pulse': {
      const notes = v['pulse.notes']?.trim()
      return block(axes ? '精力与心里的事' : '精力与心境',
        v['pulse.energy'], axes ? '' : v['pulse.mood'], v['pulse.milestones'],
        v['pulse.obsessions'], notes?.includes('暂无未说出口') ? '' : notes)
    }
    case 'feeling': {
      const bars = v['feeling.bars'] || '此刻很平，没什么起伏。'
      const tone = v['feeling.tone']
      return block('内在情绪', tone && !(bars.startsWith('此刻很平') && tone.startsWith('平常')) ? '此刻' + tone : '',
        bars, v['feeling.mix'], '这份心情只影响语气和话量，信任的起伏也只是当下的感受。')
    }
    case 'voice': {
      const summary = v['voice.summary']
      return summary && !summary.startsWith('暂未录入') ? block('说话口风参照', summary) : ''
    }
  }
}

export async function composePrompt({ modules, cfg, custom, scene, context, preview }: Options) {
  const vars: Vars = {}
  const sections: Section[] = []
  const add = (name: string, label: string, text?: string) => {
    if (text?.trim()) sections.push({ name, label, text: text.trim() })
  }
  const axes = cfg.feeling.promptMode !== 'coexist' && modules.some(m => m.id === 'feeling')
  const style = cfg.preset === 'light_chat' ? LIGHT : cfg.preset === 'roleplay' ? ROLE : BOOST
  const boost = custom.renderRpBoost(style, resolveRpBoost(cfg), cfg.customPrompt)
  const scope = scene === 'shared' ? undefined : scene === 'group' ? 'group' : 'private'
  const customSections = custom.renderEnabledModules(scope).join('\n\n')
  // 固定规则排在变化的状态之前，避免高频状态破坏前缀缓存。
  add('customModules', '自定义模块', customSections)
  for (const id of order) {
    const mod = modules.find(m => m.id === id)
    if (!mod || omitted[scene].includes(id)) continue
    const values = preview && mod.world.previewPromptVars
      ? await mod.world.previewPromptVars()
      : await mod.world.envPromptVars() ?? {}
    Object.assign(vars, values)
    const text = moduleText(id, values, axes)
    add(id, mod.label, cfg.compactTools === false ? text : rewriteCompactToolRefs(text))
  }
  const extra = context()
  if (scene !== 'group') add('agency', '兴趣与待分享', extra.agency)
  add('style', '最近语气', extra.style)
  add('relationships', '当前关系', extra.relationships)
  add('room', '当前群聊', extra.room)
  if (scene === 'work') add('work', '讨论', '讨论具体问题时，先说结论和依据。')
  vars['humanlike.rpBoost'] = boost
  vars['humanlike.sections'] = sections.map(s => s.text).join('\n\n')
  if (boost) sections.unshift({ name: 'rpBoost', label: '语感与自定义提示词', text: boost })
  return { vars, sections, customSections }
}

export type PromptSnapshot = Awaited<ReturnType<typeof composePrompt>>
const estimate = (bytes: number) => Math.round(bytes / 2.2)

/** 一次替换，用户写入的 $&、模板占位符等一律视为正文，不做二次展开。 */
export function measurePrompt(template: string, snapshot: PromptSnapshot) {
  const text = template.replace(/\{\{([\w.]+)\}\}/g, (marker, key: string) =>
    Object.hasOwn(snapshot.vars, key) ? snapshot.vars[key] : marker).trim()
  const bytes = Buffer.byteLength(text)
  const segments = snapshot.sections.map(({name, label, text}) => {
    const size = Buffer.byteLength(text)
    return { name, label, bytes: size, approxTokens: estimate(size) }
  })
  const rest = bytes - segments.reduce((n, s) => n + s.bytes, 0)
  if (rest > 0) segments.unshift({ name: 'template', label: '基础语感和分隔符', bytes: rest, approxTokens: estimate(rest) })
  return { text, bytes, approxTokens: estimate(bytes), segments, customSections: snapshot.customSections }
}
export type PromptReport = ReturnType<typeof measurePrompt>
