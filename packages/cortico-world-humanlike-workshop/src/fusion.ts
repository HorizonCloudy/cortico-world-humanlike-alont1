/** 四步确认由工坊持有。每次前进换发一次性编号，不能用客户端回传的内容跳步。 */
import { randomUUID } from 'node:crypto'
import { isRecord } from 'humanlike-playbook-schema'
import type { WorkshopPaths } from './config.ts'
import { messageOf } from './errors.ts'
import { candidate, evidence, impact, proposal, readFusion, type Proposal } from './fusion-candidate.ts'
import { askModel, judgments, modelOffer, type Choices, type FusionHost, type Material } from './fusion-model.ts'
import { checkMixReview } from './mix.ts'
import { commitMix } from './mix-history.ts'

type Scope = ReturnType<typeof readFusion>
type Step =
  | { action: 'compare' }
  | { action: 'lock' }
  | { action: 'generate', choices: Choices }
  | { action: 'adopt', choices: Choices, proposal: Proposal, digest: string }

interface Session {
  request: Scope['request']
  step: Step
  offer?: ReturnType<typeof modelOffer>
  materials?: Material[]
  generationSpent?: boolean
  busy?: boolean
}

function readChoices(raw: unknown, count: number): Choices {
  if (!isRecord(raw)) throw new Error('请选择融合方案。')
  const { base, trigger, prompt, lockTrigger, lockPrompt, noNewPermissions, guidance } = raw
  const index = (i: unknown): i is number => typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < count
  if (!index(base) || !index(trigger) || !index(prompt) || typeof lockTrigger !== 'boolean'
    || typeof lockPrompt !== 'boolean' || typeof noNewPermissions !== 'boolean'
    || typeof guidance !== 'string' || guidance.length > 2000) throw new Error('请检查来源、锁定项和引导（最多 2000 字）。')
  return { base, trigger, prompt, lockTrigger, lockPrompt, noNewPermissions, guidance }
}

function approvedMaterials(scope: Scope, raw: unknown): Material[] {
  if (!Array.isArray(raw) || raw.length !== scope.items.length) throw new Error('请逐项确认发送范围。')
  return scope.items.map(({ module, prompt }, i) => {
    const excerpt = raw[i]
    if (typeof excerpt !== 'string' || excerpt.length > 2000 || !prompt.includes(excerpt)) {
      throw new Error('摘录须来自对应的提示词，最多 2000 字。留空则不发送正文。')
    }
    return { when: module.when, unless: module.unless, inject: module.inject, excerpt }
  })
}

export class FusionSessions {
  // 只保留最近的操作及其来源摘要，不缓存整包。关闭面板未发取消时也有界。
  private readonly sessions = new Map<string, Session>()
  constructor(private readonly host: FusionHost) {}

  clear() { this.sessions.clear() }

  private next(session: Session, step: Step, result: object) {
    const token = randomUUID()
    if (this.sessions.size >= 8) this.sessions.delete(this.sessions.keys().next().value!)
    this.sessions.set(token, { ...session, step, busy: false })
    return { ...result, ok: true, token, next: step.action }
  }

  async invoke(paths: WorkshopPaths, arg: Record<string, unknown> = {}): Promise<unknown> {
    const { action, token } = arg
    try {
      if (action === 'scope') {
        const { request, items } = readFusion(paths, arg)
        const offer = modelOffer(this.host)
        const materials = items.map(({ source, module, prompt }) => ({
          label: `${source.draft.name} / ${module.id}`, when: module.when, unless: module.unless, inject: module.inject, prompt,
        }))
        const step = { action: 'compare' } as const
        return this.next({ request, step, offer }, step, { offer: offer && { ...offer }, materials })
      }
      if (typeof token !== 'string') throw new Error('请先确认范围与费用。')
      const session = this.sessions.get(token)
      if (!session) throw new Error('融合步骤已失效，请重新确认范围与费用。')
      if (action === 'cancel') {
        this.sessions.delete(token)
        return { ok: true }
      }
      const { step, request, offer } = session
      if (session.busy) throw new Error('正在处理上一步，请勿重复提交。')
      if (action === 'back' && (step.action === 'generate' || step.action === 'adopt')) {
        this.sessions.delete(token)
        return this.next(session, { action: 'lock' }, { model: !!session.materials })
      }
      if (step.action !== action) throw new Error('请按顺序确认范围、只读比较、锁定，再开始融合。')
      const scope = readFusion(paths, request)
      const advance = (next: Step, result: object) => {
        if (!this.sessions.delete(token)) throw new Error('本次融合已取消。')
        return this.next(session, next, result)
      }
      switch (step.action) {
        case 'compare': {
          if (arg.confirmed !== true || typeof arg.useModel !== 'boolean') throw new Error('请先确认范围与费用。')
          const facts = evidence(scope)
          let opinions: string[] = []
          if (arg.useModel) {
            if (!offer) throw new Error('宿主未授权模型或没有提供预算，请用手工比较。')
            const materials = approvedMaterials(scope, arg.excerpts)
            session.busy = true
            try {
              opinions = judgments(await askModel(this.host, offer, materials), materials)
              session.materials = materials
            } catch (error) {
              session.offer = undefined
              throw error
            } finally {
              session.busy = false
            }
          }
          return advance({ action: 'lock' }, { ...facts, opinions })
        }
        case 'lock': {
          const choices = readChoices(arg.choices, scope.items.length)
          return advance({ action: 'generate', choices }, {
            choices: { ...choices }, impact: impact(scope, choices.base), model: !!session.materials,
          })
        }
        case 'generate': {
          if (arg.start !== true) throw new Error('请明确选择「开始融合」。')
          const { choices } = step
          let output: Proposal = { trigger: choices.trigger, prompt: null }
          if (session.generationSpent && arg.manual !== true) throw new Error('已用完本轮模型预算，请选择手工生成或重新确认费用。')
          if (session.materials && offer && arg.manual !== true) {
            const { materials } = session
            // 第二次请求开始即耗尽本轮预算。失败、返回或重试只能手工生成。
            session.materials = undefined
            session.generationSpent = true
            session.busy = true
            try {
              output = proposal(await askModel(this.host, offer, materials, choices), scope.items.length)
            } finally {
              session.busy = false
            }
          }
          const { preview } = candidate(scope, choices, output)
          return advance({ action: 'adopt', choices, proposal: output, digest: preview.previewId }, { preview })
        }
        case 'adopt': {
          if (arg.confirmed !== true || arg.previewId !== step.digest || arg.name !== request.name) {
            throw new Error('请先核对并确认采纳本次候选。')
          }
          const { preview, files } = candidate(scope, step.choices, step.proposal)
          if (preview.previewId !== step.digest) throw new Error('候选已变化，请重新生成。')
          checkMixReview(preview, arg)
          const result = commitMix({ paths, draft: request.name, beforeDigest: request.expectedHash, files, mapping: preview.mapping })
          if (result.ok) this.sessions.delete(token)
          return result
        }
      }
    } catch (error) {
      return { ok: false, code: 'E_FUSION', reason: messageOf(error) }
    }
  }
}
