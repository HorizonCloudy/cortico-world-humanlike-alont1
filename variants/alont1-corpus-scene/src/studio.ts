import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { World } from 'cortico/core/types.ts'
import { readJsonSafe, writeJsonAtomic } from './store-util.ts'

import {
  exportWorldBackup,
  importWorldBackup,
  listCorruptBackups,
  recoverCorruptBackup,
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
import type { CorpusWorld } from './modules/corpus/world.ts'

const APPROX_BYTES_PER_TOKEN = 2.2

/** 按点分路径读配置值；缺哪层就返回 undefined，不抛错。 */
function readConfigPath(source: unknown, key: string): unknown {
  let node: unknown = source
  for (const part of key.split('.')) {
    if (!node || typeof node !== 'object') return undefined
    node = (node as Record<string, unknown>)[part]
  }
  return node
}

export interface StudioContext {
  cfg: HumanlikeConfigSection
  moduleDataDir: string
  envPromptFile: string
  modules: ReadonlyArray<{ id: HumanlikeModuleName; world: World; label: string }>
  custom: CustomStore
  rhythm: RhythmScheduler
  agency: AgencyEngine
  bus: HumanlikeBus
  aiClicheHits: () => number
  recentClicheHits: () => ClicheHitRecord[]
  clearRecentClicheHits: () => void
  envPromptVars: () => Promise<Record<string, string>>
  renderModuleSection: (id: HumanlikeModuleName, vars: Record<string, string>) => string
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
  const corpusMod = findMod<CorpusWorld>('corpus')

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
    const lifeVars = lifeMod ? await lifeMod.envPromptVars() : {}
    return {
      preset: ctx.cfg.preset ?? 'custom',
      rpBoostBuiltin: resolveRpBoost(ctx.cfg),
      compactTools: ctx.cfg.compactTools !== false,
      lifeProfile: ctx.cfg.life?.profile ?? 'default',
      lifeSummary: lifeVars['life.block'] ?? '',
      enabledModules: ctx.modules.map((m) => ({ id: m.id, label: m.label })),
      affinity: affinityMod?.studioSnapshot() ?? null,
      pulse: pulseMod?.studioSnapshot() ?? null,
      feeling: feelingMod ? await feelingMod.studioSnapshot() : null,
      voice: voiceMod?.studioSnapshot() ?? null,
      corpus: corpusMod?.studioSnapshot() ?? null,
      aiClicheHits: ctx.aiClicheHits(),
      recentClicheHits: ctx.recentClicheHits(),
      agency: ctx.agency.snapshot(),
      sceneMode: ctx.agency.activeSceneMode(),
      rhythm: { ...ctx.rhythm.status(), auditTail: ctx.rhythm.auditTail(12) },
      custom: ctx.custom.get(),
    }
  }
  if (method === 'previewPrompt') {
    const vars = await ctx.envPromptVars()
    let tpl = readFileSync(ctx.envPromptFile, 'utf8')
    for (const [k, val] of Object.entries(vars)) tpl = tpl.replaceAll(`{{${k}}}`, val)
    const text = tpl.trim()
    const bytes = Buffer.byteLength(text, 'utf8')
    const breakdown: Array<{ label: string; bytes: number; approxTokens: number }> = []
    const rpBytes = Buffer.byteLength(vars['humanlike.rpBoost'] ?? '', 'utf8')
    if (rpBytes > 0) breakdown.push({ label: 'rpBoost / 自定义提示词', bytes: rpBytes, approxTokens: Math.round(rpBytes / APPROX_BYTES_PER_TOKEN) })
    for (const mod of ctx.modules) {
      const part = await mod.world.envPromptVars()
      const sec = ctx.renderModuleSection(mod.id, part ?? {})
      const b = Buffer.byteLength(sec, 'utf8')
      if (b > 0) breakdown.push({ label: mod.label, bytes: b, approxTokens: Math.round(b / APPROX_BYTES_PER_TOKEN) })
    }
    const customSecs = ctx.custom.renderEnabledModules().join('\n\n')
    const cBytes = Buffer.byteLength(customSecs, 'utf8')
    if (cBytes > 0) breakdown.push({ label: '自定义模块', bytes: cBytes, approxTokens: Math.round(cBytes / APPROX_BYTES_PER_TOKEN) })
    const warnings = auditPromptHealth({
      customPrompt: ctx.custom.get().customPrompt || String(ctx.cfg.customPrompt ?? ''),
      customSections: customSecs,
      enabledIds: ctx.modules.map((m) => m.id),
    })
    return { text, bytes, approxTokens: Math.round(bytes / APPROX_BYTES_PER_TOKEN), breakdown, warnings }
  }
  if (method === 'saveCustomPrompt') {
    return ctx.custom.setPrompt({
      rpBoostMode: payload.rpBoostMode as RpBoostMode | undefined,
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
  const backupCtx = (): BackupContext => ({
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
      { key: 'corpusMeta', file: 'corpus/meta.json', enabled: !!corpusMod, target: corpusMod },
      { key: 'agency', file: 'agency.json', target: ctx.agency },
      { key: 'rhythm', file: 'rhythm.json', target: ctx.rhythm },
    ],
  })
  if (method === 'exportBackup') return exportWorldBackup(ctx.moduleDataDir)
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
      await voiceMod.setLearnEnabled(enabled)
      return { message: enabled ? '已开启自动学话。' : '已关闭自动学话。' }
    }
    if (action === 'syncNow') {
      const r = await voiceMod.flushLearnSync()
      if (!r.enabled) throw new Error('自动学话还没开启：先点「开启自动学话」再同步。')
      if (r.error) throw new Error(`同步失败：${r.error}`)
      const head = r.processed > 0
        ? `已同步 ${r.processed} 条事件，新收 ${r.ingested} 条真人消息`
        : '已是最新，没有新事件'
      return { message: `${head}（事件游标 #${r.cursor}）。` }
    }
    if (action === 'acceptCandidate') {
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
  if (method === 'corpusAction') {
    if (!corpusMod) throw new Error('语料（corpus）模块未启用')
    const action = String(payload.action ?? '')
    const kinds = ['auto', 'corpus', 'prompt', 'card', 'lorebook'] as const
    const kind = kinds.find((entry) => entry === payload.kind) ?? 'auto'
    const bytesOf = (): Uint8Array => new Uint8Array(Buffer.from(String(payload.base64 ?? ''), 'base64'))
    const nameOf = (): string => String(payload.name ?? 'upload.txt')
    if (action === 'preview') return corpusMod.preview({ bytes: bytesOf(), name: nameOf(), mime: typeof payload.mime === 'string' ? payload.mime : undefined, kind })
    if (action === 'importFile') return corpusMod.importBytes({ bytes: bytesOf(), name: nameOf(), mime: typeof payload.mime === 'string' ? payload.mime : undefined, kind })
    if (action === 'importUrl') return corpusMod.importUrl(String(payload.url ?? ''), kind)
    if (action === 'importPaste') return corpusMod.importPaste(String(payload.text ?? ''), String(payload.title ?? '粘贴文本'), kind === 'prompt' ? 'prompt' : 'auto')
    if (action === 'ffaList') return corpusMod.ffaEntries(Number.isSafeInteger(payload.offset) ? Number(payload.offset) : 0)
    if (action === 'ffaUsage') return corpusMod.ffaUsage()
    if (action === 'ffaImport') return corpusMod.ffaImport(String(payload.item ?? ''), String(payload.version ?? ''), kind)
    if (action === 'docs') return corpusMod.listDocs(Number.isSafeInteger(payload.limit) ? Number(payload.limit) : 50)
    if (action === 'doc') return corpusMod.getDoc(String(payload.id ?? '')) ?? null
    if (action === 'deleteDoc') return { message: corpusMod.deleteDoc(String(payload.id ?? '')) ? '已删除该文档。' : '没有找到该文档。' }
    if (action === 'deleteSource') return { message: corpusMod.deleteSource(String(payload.id ?? '')) ? '已删除该来源及其文档。' : '没有找到该来源。' }
    if (action === 'prompts') return corpusMod.listPrompts()
    if (action === 'togglePrompt') return { message: corpusMod.togglePrompt(String(payload.id ?? ''), payload.enabled === true) ? '已更新提示词开关。' : '没有找到该提示词。' }
    if (action === 'updatePrompt') {
      return { message: corpusMod.updatePrompt(String(payload.id ?? ''), { ...(typeof payload.title === 'string' ? { title: payload.title } : {}), ...(typeof payload.text === 'string' ? { text: payload.text } : {}), ...(typeof payload.scope === 'string' ? { scope: payload.scope as 'all' | 'private' | 'group' } : {}) }) ? '已保存提示词。' : '没有找到该提示词。' }
    }
    if (action === 'deletePrompt') return { message: corpusMod.deletePrompt(String(payload.id ?? '')) ? '已删除该提示词。' : '没有找到该提示词。' }
    if (action === 'lorebook') return corpusMod.listLorebook()
    if (action === 'toggleLorebook') return { message: corpusMod.toggleLorebook(String(payload.id ?? ''), payload.enabled === true) ? '已更新世界书条目。' : '没有找到该条目。' }
    if (action === 'deleteLorebook') return { message: corpusMod.deleteLorebook(String(payload.id ?? '')) ? '已删除该世界书条目。' : '没有找到该条目。' }
    if (action === 'search') return corpusMod.search(String(payload.query ?? ''), Number.isSafeInteger(payload.k) ? Number(payload.k) : 5)
    if (action === 'mine') return { message: `已挖掘 ${corpusMod.mineLexicon()} 个梗词候选。` }
    if (action === 'terms') return corpusMod.listTerms(typeof payload.status === 'string' ? payload.status as 'candidate' | 'approved' | 'rejected' : undefined)
    if (action === 'setTerm') return { message: corpusMod.setTerm(String(payload.term ?? ''), { ...(typeof payload.status === 'string' ? { status: payload.status as 'candidate' | 'approved' | 'rejected' } : {}), ...(typeof payload.meaning === 'string' ? { meaning: payload.meaning } : {}) }) ? '已更新词条。' : '没有找到该词条。' }
    if (action === 'export') return corpusMod.exportData(payload.kind === 'docs' || payload.kind === 'prompts' || payload.kind === 'lexicon' ? payload.kind : 'all')
    throw new Error('corpusAction 只支持 preview/importFile/importUrl/importPaste/ffaList/ffaImport/ffaUsage/docs/doc/deleteDoc/deleteSource/prompts/togglePrompt/updatePrompt/deletePrompt/lorebook/toggleLorebook/deleteLorebook/search/mine/terms/setTerm/export')
  }
  if (method === 'sceneAction') {
    const draftFile = join(ctx.moduleDataDir, 'scene-draft.json')
    const backupFile = join(ctx.moduleDataDir, 'scene-backups.json')
    const action = String(payload.action ?? '')
    if (action === 'current') {
      const keys = Array.isArray(payload.keys) ? payload.keys.map(String) : []
      const values: Record<string, unknown> = {}
      for (const key of keys) values[key] = readConfigPath(ctx.cfg, key)
      return values
    }
    if (action === 'getDraft') return readJsonSafe<Record<string, unknown> | null>(draftFile, () => null, 'scene-draft.json')
    if (action === 'saveDraft') {
      writeJsonAtomic(draftFile, payload.draft && typeof payload.draft === 'object' ? payload.draft : {}, 1)
      return { message: '草稿已保存。' }
    }
    if (action === 'clearDraft') {
      rmSync(draftFile, { force: true })
      return { message: '草稿已丢弃。' }
    }
    if (action === 'backup') {
      const list = readJsonSafe<Array<Record<string, unknown>>>(backupFile, () => [], 'scene-backups.json')
      list.push({ at: Date.now(), reason: String(payload.reason ?? '情景面板'), values: payload.values && typeof payload.values === 'object' ? payload.values : {} })
      writeJsonAtomic(backupFile, list.slice(-20), 1)
      return { message: '已备份旧配置。' }
    }
    if (action === 'listBackups') return readJsonSafe(backupFile, () => [], 'scene-backups.json')
    throw new Error('sceneAction 只支持 current/getDraft/saveDraft/clearDraft/backup/listBackups')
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
  if (method === 'recoverCorrupt') return recoverCorruptBackup(backupCtx(), payload)
  throw new Error(`人味养成台不支持方法：${method}`)
}
