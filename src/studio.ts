import { guided } from './scenes.ts'
import type { World } from 'cortico/core/types.ts'

import {
  exportWorldBackup,
  importWorldBackup,
  listCorruptBackups,
  recoverForStudio,
  type BackupContext,
} from './backup.ts'
import type { AgencyEngine } from './agency.ts'
import type { HumanlikeBus } from './bus.ts'
import { resolveRpBoost, type HumanlikeConfigSection, type HumanlikeModuleName } from './config.ts'
import type { CustomModuleScope, CustomStore, RpBoostMode } from './custom-store.ts'
import type { ClicheHitRecord } from './hygiene.ts'
import { auditPromptHealth, PROMPT_TARGET_CHARS } from './prompt-health.ts'
import { appendConsent } from './safety/consent-ledger.ts'
import type { RhythmScheduler } from './rhythm.ts'
import type { AffinityWorld } from './modules/affinity/world.ts'
import type { FeelingModule } from './modules/feeling/world.ts'
import type { LearnWorld } from './modules/learn/world.ts'
import type { LifeWorld } from './modules/life/world.ts'
import type { MindWorld } from './modules/mind/world.ts'
import type { PulseWorld } from './modules/pulse/world.ts'
import type { TogetherWorld } from './modules/together/world.ts'
import type { VoiceWorld } from './modules/voice/world.ts'

import type { PromptReport } from './prompt.ts'

export interface StudioContext {
  cfg: HumanlikeConfigSection
  moduleDataDir: string
  modules: ReadonlyArray<{ id: HumanlikeModuleName; world: World; label: string }>
  custom: CustomStore
  rhythm: RhythmScheduler
  agency: AgencyEngine
  bus: HumanlikeBus
  aiClicheHits: () => number
  recentClicheHits: () => ClicheHitRecord[]
  clearRecentClicheHits: () => void
  promptReport: () => Promise<PromptReport>
}

export { auditPromptHealth, PROMPT_TARGET_CHARS }

/** 处理人味养成台（studio）面板全部 RPC 请求，与 World 生命周期解耦。 */
export async function dispatchStudioRpc(ctx: StudioContext, method: string, args: unknown[]): Promise<unknown> {
  const payload = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Record<string, unknown>
  const findMod = <T>(id: HumanlikeModuleName) => ctx.modules.find((m) => m.id === id)?.world as T | undefined
  const affinityMod = findMod<AffinityWorld>('affinity')
  const pulseMod = findMod<PulseWorld>('pulse')
  const lifeMod = findMod<LifeWorld>('life')
  const feelingMod = findMod<FeelingModule>('feeling')
  const learnMod = findMod<LearnWorld>('learn')
  const togetherMod = findMod<TogetherWorld>('together')
  const mindMod = findMod<MindWorld>('mind')
  const voiceMod = findMod<VoiceWorld>('voice')

  /** 破坏性操作留一笔授权账：动作、对象、结果，不记聊天原文。 */
  const withConsent = <T>(action: string, detail: string, run: () => T): T => {
    try {
      const result = run()
      appendConsent(ctx.moduleDataDir, { action, detail, ok: true })
      return result
    } catch (error) {
      appendConsent(ctx.moduleDataDir, { action, detail, ok: false })
      throw error
    }
  }

  if (method === 'overview') {
    const lifeVars = lifeMod ? await lifeMod.previewPromptVars() : {}
    return {
      sceneConsole: true,
      preset: ctx.cfg.preset ?? 'custom',
      supportsStyleCue: resolveRpBoost(ctx.cfg),
      rpBoostBuiltin: ctx.custom.builtinActive(resolveRpBoost(ctx.cfg), ctx.cfg.customPrompt),
      compactTools: ctx.cfg.compactTools !== false,
      lifeProfile: ctx.cfg.life?.profile ?? 'default',
      lifeSummary: lifeVars['life.block'] ?? '',
      enabledModules: ctx.modules.map((m) => ({ id: m.id, label: m.label })),
      affinity: affinityMod?.studioSnapshot() ?? null,
      pulse: pulseMod?.studioSnapshot() ?? null,
      feeling: feelingMod ? await feelingMod.studioSnapshot() : null,
      voice: voiceMod?.studioSnapshot() ?? null,
      aiClicheHits: ctx.aiClicheHits(),
      recentClicheHits: ctx.recentClicheHits(),
      agency: { ...ctx.agency.snapshot(), interests: ctx.agency.interestCards() },
      sceneMode: ctx.agency.activeSceneMode(),
      rhythm: { ...ctx.rhythm.status(), auditTail: ctx.rhythm.auditTail(12) },
      custom: ctx.custom.get(),
    }
  }
  if (method === 'previewPrompt') {
    const { text, bytes, approxTokens, customSections, segments } = await ctx.promptReport()
    const breakdown = segments.map(({ label, bytes, approxTokens }) => ({ label, bytes, approxTokens }))
    const warnings = auditPromptHealth({
      customPrompt: ctx.custom.get().customPrompt || String(ctx.cfg.customPrompt ?? ''),
      customSections,
      enabledIds: ctx.modules.map((m) => m.id),
    })
    return { text, bytes, approxTokens, breakdown, warnings }
  }
  if (method === 'saveCustomPrompt') {
    return ctx.custom.setPrompt({
      rpBoostMode: payload.rpBoostMode as RpBoostMode | undefined,
      repeatStyle: typeof payload.repeatStyle === 'boolean' ? payload.repeatStyle : undefined,
      customPrompt: typeof payload.customPrompt === 'string' ? payload.customPrompt : undefined,
    })
  }
  if (method === 'upsertCustomModule') {
    return ctx.custom.upsertModule({
      id: typeof payload.id === 'string' ? payload.id : undefined,
      title: String(payload.title ?? ''),
      content: String(payload.content ?? ''),
      enabled: typeof payload.enabled === 'boolean' ? payload.enabled : undefined,
      scope: payload.scope as CustomModuleScope | undefined,
    })
  }
  if (method === 'toggleCustomModule') {
    const ok = ctx.custom.toggleModule(String(payload.id ?? ''), Boolean(payload.enabled))
    if (!ok) throw new Error('未找到对应的自定义模块')
    return { ok: true }
  }
  if (method === 'deleteCustomModule') {
    const ok = ctx.custom.deleteModule(String(payload.id ?? ''))
    if (!ok) throw new Error('未找到对应的自定义模块')
    return { ok: true }
  }
  if (method === 'syncPersonMessages') {
    if (!affinityMod) throw new Error('交情模块（affinity）未启用')
    const message = await affinityMod.syncPerson(String(payload.account ?? ''))
    return { message, affinity: affinityMod.studioSnapshot() }
  }
  if (method === 'updatePersonProfile') {
    if (!affinityMod) throw new Error('交情模块（affinity）未启用')
    const tags = Array.isArray(payload.tags)
      ? payload.tags.map(String)
      : typeof payload.tagsText === 'string'
        ? payload.tagsText.split(/[,，、/\s]+/).filter(Boolean)
        : undefined
    return {
      message: affinityMod.updateProfileDirect({
        account: String(payload.account ?? ''),
        callAs: typeof payload.callAs === 'string' ? payload.callAs : undefined,
        tags,
        avoid: typeof payload.avoid === 'string' ? payload.avoid : undefined,
      }),
    }
  }
  if (method === 'quickAdjustScore') {
    if (!affinityMod) throw new Error('交情模块（affinity）未启用')
    return { message: affinityMod.quickAdjustScore(String(payload.account ?? ''), Number(payload.delta)) }
  }
  if (method === 'setPersonScore') {
    if (!affinityMod) throw new Error('交情模块（affinity）未启用')
    return { message: affinityMod.setScore(String(payload.account ?? ''), Number(payload.score), typeof payload.reason === 'string' ? payload.reason : '') }
  }
  if (method === 'removePerson') {
    if (!affinityMod) throw new Error('交情模块（affinity）未启用')
    return { message: affinityMod.removePerson(String(payload.account ?? '')) }
  }
  if (method === 'addPersonEmotion') {
    if (!affinityMod) throw new Error('交情模块（affinity）未启用')
    const kind = payload.kind === 'upset' ? 'upset' : 'happy'
    return { message: affinityMod.addEmotion(String(payload.account ?? ''), kind, Number(payload.intensity ?? 3), String(payload.reason ?? '')) }
  }
  if (method === 'removePersonEmotion') {
    if (!affinityMod) throw new Error('交情模块（affinity）未启用')
    return { message: affinityMod.removeEmotion(String(payload.account ?? ''), Number(payload.index ?? 0)) }
  }
  if (method === 'clearPersonEmotions') {
    if (!affinityMod) throw new Error('交情模块（affinity）未启用')
    return { message: withConsent('clearPersonEmotions', String(payload.account ?? ''), () => affinityMod.clearEmotions(String(payload.account ?? ''))) }
  }
  if (method === 'removeGroupVibe') {
    if (!affinityMod) throw new Error('交情模块（affinity）未启用')
    return { message: affinityMod.removeGroup(String(payload.groupId ?? '')) }
  }
  if (method === 'setHushed') {
    const hushed = payload.hushed === true || payload.on === true
    ctx.rhythm.setHushed(hushed)
    return { message: hushed ? '已开启「先别吵」：所有主动推送暂停，直到你恢复。' : '已恢复主动提醒。' }
  }
  if (method === 'clearRhythmAudit') {
    withConsent('clearRhythmAudit', 'rhythm-audit.jsonl', () => ctx.rhythm.clearAudit())
    return { message: '已清空闸门日志。' }
  }
  if (method === 'clearMood') {
    if (!pulseMod) throw new Error('心境脉冲模块（pulse）未启用')
    return { message: withConsent('clearMood', 'pulse.mood', () => pulseMod.clearMood()) }
  }
  if (method === 'editNote') {
    if (!pulseMod) throw new Error('心境脉冲模块（pulse）未启用')
    const ttl = payload.ttlHours === undefined ? undefined : Number(payload.ttlHours)
    return { message: pulseMod.editNote(String(payload.id ?? ''), String(payload.text ?? ''), ttl) }
  }
  if (method === 'deleteNote') {
    if (!pulseMod) throw new Error('心境脉冲模块（pulse）未启用')
    return { message: pulseMod.deleteNote(String(payload.id ?? '')) }
  }
  if (method === 'editObsession') {
    if (!pulseMod) throw new Error('心境脉冲模块（pulse）未启用')
    const days = payload.days === undefined ? undefined : Number(payload.days)
    return { message: pulseMod.editObsession(String(payload.id ?? ''), String(payload.text ?? ''), days) }
  }
  if (method === 'deleteObsession') {
    if (!pulseMod) throw new Error('心境脉冲模块（pulse）未启用')
    return { message: pulseMod.deleteObsession(String(payload.id ?? '')) }
  }
  const statsOnly = ctx.cfg.voice?.learn?.bufferCap === 0
  const backupCtx = (): BackupContext => ({
    omitVoiceCandidates: statsOnly,
    moduleDataDir: ctx.moduleDataDir,
    feeling: feelingMod,
    entries: [
      { key: 'affinity', file: 'affinity.json', enabled: !!affinityMod, target: affinityMod },
      { key: 'pulse', file: 'pulse.json', enabled: !!pulseMod, target: pulseMod },
      { key: 'custom', file: 'custom.json', target: ctx.custom },
      { key: 'learn', file: 'learn.json', enabled: !!learnMod, target: learnMod },
      { key: 'life', file: 'life.json', enabled: !!lifeMod, target: lifeMod },
      { key: 'together', file: 'together.json', enabled: !!togetherMod, target: togetherMod },
      { key: 'mind', file: 'mind.json', enabled: !!mindMod, target: mindMod },
      { key: 'voice', file: 'voice.json', enabled: !!voiceMod, target: voiceMod },
      { key: 'agency', file: 'agency.json', target: ctx.agency },
      { key: 'rhythm', file: 'rhythm.json', target: ctx.rhythm },
    ],
  })
  if (method === 'exportBackup') {
    return exportWorldBackup(ctx.moduleDataDir, backupCtx())
  }
  if (method === 'importBackup') {
    try {
      const result = await importWorldBackup(backupCtx(), payload)
      appendConsent(ctx.moduleDataDir, { action: 'importBackup', detail: result.restored.join('、'), ok: true })
      return result
    } catch (error) {
      appendConsent(ctx.moduleDataDir, { action: 'importBackup', detail: '失败', ok: false })
      throw error
    }
  }
  if (method === 'upsertGroupVibe') {
    if (!affinityMod) throw new Error('交情模块（affinity）未启用')
    const tool = affinityMod.tools().find((t) => t.name === 'humanlike_group_vibe')
    if (!tool) throw new Error('未找到群氛围工具')
    const res = await tool.handler({ action: 'set', ...payload }, {} as never)
    return { message: typeof res === 'string' ? res : JSON.stringify(res) }
  }
  if (method === 'pulseAction') {
    if (!pulseMod) throw new Error('心境脉冲模块（pulse）未启用')
    const compactTool = pulseMod.tools().find((t) => t.name === 'humanlike_pulse')
    if (compactTool) {
      const res = await compactTool.handler(payload, {} as never)
      return { message: typeof res === 'string' ? res : (res as { text?: string })?.text ?? JSON.stringify(res) }
    }
    const action = String(payload.action ?? '')
    const map: Record<string, string> = {
      mood: 'humanlike_mood_shift',
      note: 'humanlike_inner_note',
      clear_note: 'humanlike_inner_clear',
      obsession: 'humanlike_obsession_set',
      milestone: 'humanlike_milestone',
      del_milestone: 'humanlike_milestone',
    }
    const tool = pulseMod.tools().find((t) => t.name === map[action])
    if (!tool) throw new Error(`不支持的 pulse 操作：${action}`)
    const mappedArgs = action === 'milestone' ? { ...payload, action: 'set' } : action === 'del_milestone' ? { ...payload, action: 'del' } : payload
    const res = await tool.handler(mappedArgs, {} as never)
    return { message: typeof res === 'string' ? res : (res as { text?: string })?.text ?? JSON.stringify(res) }
  }
  if (method === 'feelingAction') {
    if (!feelingMod) throw new Error('内在情绪模块（feeling）未启用')
    const action = String(payload.action ?? 'now')
    if (action === 'now') return { message: await feelingMod.readNow() }
    if (action === 'feel') {
      const changes = payload.changes && typeof payload.changes === 'object' ? payload.changes as Record<string, unknown> : {}
      return { message: await feelingMod.feel({ changes, why: payload.why }) }
    }
    if (action === 'clearLinks') {
      withConsent('clearFeelingLinks', 'feeling-links.json', () => feelingMod.clearLinks())
      return { message: '已清空联动日志。' }
    }
    throw new Error('feelingAction 只支持 now、feel、clearLinks')
  }
  if (method === 'voiceAction') {
    if (!voiceMod) throw new Error('口风（voice）模块未启用')
    const action = String(payload.action ?? '')
    if (action === 'toggleLearn') {
      const enabled = Boolean(payload.enabled)
      if (guided(ctx.cfg.preset) && enabled) throw new Error('当前场景只用已收录的口风。要自动学话，请在自定义场景单独开启。')
      await voiceMod.setLearnEnabled(enabled)
      return { message: enabled ? '已开启自动学话。' : '已关闭自动学话。' }
    }
    if (action === 'syncNow') return { message: await voiceMod.flushLearnSync() }
    if (action === 'acceptCandidate') {
      if (statsOnly) return { message: '当前仅统计口风，没有可收录的候选原话。' }
      const id = String(payload.id ?? '').trim()
      if (!id) throw new Error('请提供候选 ID')
      const scene = typeof payload.scene === 'string' && payload.scene.trim() ? payload.scene.trim() : undefined
      const msg = voiceMod.acceptCandidates([id], true, scene)
      ctx.bus.emit('voice:learned', { scene: scene ?? 'default', count: 1 })
      return { message: msg }
    }
    if (action === 'dropCandidate') {
      const id = String(payload.id ?? '').trim()
      if (!id) throw new Error('请提供候选 ID')
      return { message: voiceMod.dropCandidate(id) ? '已丢弃该候选句。' : '未找到对应候选句。' }
    }
    throw new Error('voiceAction 只支持 toggleLearn、syncNow、acceptCandidate、dropCandidate')
  }
  if (method === 'addInterest') {
    if (typeof payload.topic !== 'string' || !payload.topic.trim()) throw new Error('请填想琢磨的话题。')
    ctx.agency.addIdea(payload.topic, typeof payload.why === 'string' ? payload.why : undefined)
    return { message: '记下了，有空再琢磨。' }
  }
  if (method === 'pauseInterest' || method === 'resumeInterest' || method === 'dropInterest') {
    const id = String(payload.id ?? '')
    if (!ctx.agency.interestCards().some(i => i.id === id)) throw new Error('这个话题已结束或过期。')
    if (method === 'dropInterest') {
      withConsent(method, id, () => ctx.agency.drop(id))
      return { message: '已删除话题、进展和对应的待分享内容。' }
    }
    const pause = method === 'pauseInterest'
    ctx.agency.pauseInterest(id, pause)
    return { message: pause ? '已搁置一天。' : '已恢复，仍按原来的节奏继续。' }
  }
  if (method === 'removePreference') {
    const ok = ctx.agency.removePreference(String(payload.topic ?? ''))
    return { message: ok ? '已删除该长期偏好。' : '未找到对应偏好条目。' }
  }
  if (method === 'clearFootprints') {
    ctx.agency.clearFootprints()
    return { message: '已清空 12 小时跨渠道足迹。' }
  }
  if (method === 'clearRecentClicheHits') {
    ctx.clearRecentClicheHits()
    return { message: '已清空 AI 腔命中明细。' }
  }
  if (method === 'upsertGroupRole') {
    if (!affinityMod) throw new Error('交情模块（affinity）未启用')
    return { message: affinityMod.upsertGroupRole(String(payload.groupId ?? ''), String(payload.member ?? ''), String(payload.label ?? '')) }
  }
  if (method === 'removeGroupRole') {
    if (!affinityMod) throw new Error('交情模块（affinity）未启用')
    return { message: affinityMod.removeGroupRole(String(payload.groupId ?? ''), String(payload.member ?? '')) }
  }
  if (method === 'listCorrupt') return listCorruptBackups(ctx.moduleDataDir)
  if (method === 'recoverCorrupt') return recoverForStudio(backupCtx(), payload)
  throw new Error(`人味养成台不支持方法：${method}`)
}
